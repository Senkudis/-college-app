/**
 * /api/nfc — الحضور ببطاقة الجامعة (ميزة تجريبية).
 *
 * كل المسارات خلف مفتاح NFC_ATTENDANCE_ENABLED: إن كان مطفأً ترد 404 وكأن
 * الميزة غير موجودة. لا شيء هنا يعدّل مجموعة قائمة إلا عند «اعتماد» الدكتور
 * للجلسة، فتُدمج النتيجة في سجل Attendance لنفس (المادة، اليوم) — دمجاً لا
 * يحوّل حاضراً إلى غائب أبداً.
 *
 * رموز الرفض: unknown_card, invalid_signature, bad_uid, suspended, lost,
 * expired, inactive_account, not_enrolled, session_closed, wrong_direction,
 * bad_client_time, event_id_conflict — والتكرار يرجع result: "duplicate".
 */
const router = require("express").Router();
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");

const auth = require("../middleware/auth.middleware");
const role = require("../middleware/role.middleware");
const { success, fail, notFound, serverError } = require("../utils/response");
const { enrolledStudentFilter } = require("../utils/studentCount");
const { notifyLowAttendance } = require("../utils/attendanceAlerts");
const nfc = require("../utils/nfc");
const gate = require("../utils/nfcGate");
const photos = require("../utils/nfcPhoto");
const multer = require("multer");

const User = require("../models/User");
const Subject = require("../models/Subject");
const Batch = require("../models/Batch");
const Attendance = require("../models/Attendance");
const excuses = require("../utils/attendanceExcuses");
const NfcCard = require("../models/NfcCard");
const NfcSession = require("../models/NfcSession");
const NfcTap = require("../models/NfcTap");
const NfcAudit = require("../models/NfcAudit");
const nfcSun = require("../utils/nfcSun");
const ntag = require("../utils/ntag424");

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[a-f0-9]{24}$/i.test(String(v));
const sid = (v) => (v && v._id ? String(v._id) : v ? String(v) : "");
const isAdminLike = (user) => (user.roles || []).some(r => r === "dean" || r === "admin");

const CLOCK_SKEW_MS = 5 * 60 * 1000;
const BURST_WINDOW_MS = 10 * 1000;
const BURST_COUNT = 6;
const MAX_BATCH = 200;
const MAX_IMPORT = 2000;

const REASON_AR = {
  unknown_card: "بطاقة غير مسجلة",
  invalid_signature: "بطاقة غير موثوقة (توقيع غير صالح)",
  bad_uid: "تعذّرت قراءة معرّف البطاقة",
  suspended: "البطاقة موقوفة",
  lost: "البطاقة مُبلَّغ عن فقدها",
  expired: "البطاقة منتهية الصلاحية",
  inactive_account: "حساب الطالب غير نشط",
  not_enrolled: "الطالب غير مسجل في هذه المادة",
  session_closed: "الجلسة مغلقة",
  wrong_direction: "هذه الجلسة لا تسجل الخروج",
  bad_client_time: "وقت الجهاز غير منطقي",
  event_id_conflict: "معرّف العملية مستخدم في جلسة أخرى",
  duplicate: "مُسجَّل مسبقاً في هذه الجلسة",
  invalid_sun: "بطاقة غير أصلية (فشل التحقق)",
  sun_replay: "رابط البطاقة مستعمل من قبل — نسخة لا البطاقة",
  sun_disabled: "التحقق من بطاقات 424 غير مُعدّ على الخادم"
};

/* ───────────── مفتاح التشغيل: 404 حين يكون مطفأً ───────────── */
router.use(async (req, res, next) => {
  try {
    if (await nfc.isNfcEnabled()) return next();
  } catch { /* نعامله كمطفأ */ }
  return notFound(res);
});

/* ───────────── أي تغيير على البطاقات يمسح ذاكرة البوابة المؤقتة ───────────── */
router.use(["/cards", "/me/card"], (req, res, next) => {
  if (req.method !== "GET") res.on("finish", () => { if (res.statusCode < 400) gate.clearCardCache(); });
  next();
});

/* ───────────── حدود الطلبات (لكل مستخدم بعد المصادقة) ───────────── */
function userLimiter(windowMs, max, message) {
  return rateLimit({
    windowMs, max,
    standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => `nfc:${req.user?.id || "anon"}:${req.baseUrl}${req.route?.path || req.path}`,
    handler: (req, res) => res.status(429).json({ success: false, message }),
    validate: { ip: false, default: false }
  });
}
const tapLimiter = userLimiter(60 * 1000, 150, "عدد كبير من عمليات المسح خلال دقيقة، انتظر قليلاً");
const batchLimiter = userLimiter(60 * 1000, 20, "عدد كبير من دفعات المزامنة، انتظر قليلاً");
const checkinLimiter = userLimiter(60 * 1000, 10, "محاولات كثيرة، انتظر دقيقة ثم أعد المحاولة");

/* ───────────── أدوات مشتركة ───────────── */
async function audit(actor, action, entity, entityId, meta = {}) {
  try {
    await NfcAudit.create({ actor: actor || null, action, entity, entityId: entityId ? String(entityId) : null, meta });
  } catch (e) {
    console.error("[NFC] audit failed:", e.message);
  }
}

function canManageSession(user, session, subject) {
  if (isAdminLike(user)) return true;
  if (sid(session.doctor) === String(user.id)) return true;
  if (subject && sid(subject.doctor) === String(user.id)) return true;
  return (session.delegates || []).some(d => sid(d) === String(user.id));
}

async function loadSessionFor(req, res, { manage = true } = {}) {
  const id = req.params.id || req.body?.session_id;
  if (!isId(id)) { fail(res, "معرّف الجلسة غير صالح", 400); return null; }
  const session = await NfcSession.findById(id);
  if (!session) { notFound(res, "الجلسة غير موجودة"); return null; }
  const subject = await Subject.findById(session.subject).select("name doctor batches").lean();
  if (manage && !canManageSession(req.user, session, subject)) {
    fail(res, "لا تملك صلاحية إدارة هذه الجلسة", 403);
    return null;
  }
  return { session, subject };
}

async function enrolledStudents(subject) {
  const batches = (subject?.batches || []).map(sid).filter(Boolean);
  if (!batches.length) return [];
  return User.find(enrolledStudentFilter({ batch: { $in: batches } }))
    .select("name email studentId batch")
    .sort({ name: 1 })
    .lean();
}

async function namesById(Model, ids) {
  const uniq = [...new Set(ids.filter(isId))];
  if (!uniq.length) return new Map();
  const docs = await Model.find({ _id: { $in: uniq } }).select("name").lean();
  return new Map(docs.map(d => [String(d._id), d.name]));
}

function isEnrolled(student, subject) {
  const b = sid(student?.batch);
  return Boolean(b) && (subject?.batches || []).some(x => sid(x) === b);
}

function sessionIsLive(session, now = Date.now()) {
  return session.status === "open" && new Date(session.closesAt).getTime() >= now;
}

function tapView(result, extra = {}) {
  return {
    result: result.result,
    reason: result.reason || null,
    message: result.result === "accepted" ? "تم تسجيل الحضور"
      : REASON_AR[result.result === "duplicate" ? "duplicate" : result.reason] || "مرفوض",
    student: result.student || null,
    flags: result.flags || [],
    replayed: Boolean(result.replayed),
    ...extra
  };
}

function validEventId(v) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v);
  return /^[A-Za-z0-9_.:\-]{6,80}$/.test(s) ? s : false;
}

/**
 * قلب الميزة: يعالج تسجيلاً واحداً (بطاقة أو QR أو مزامنة) بالقواعد نفسها.
 * input: { uid?, token?, client_event_id?, client_tapped_at?, direction? }
 * knownStudent: للـQR — الطالب معروف من حسابه فلا بطاقة.
 */
async function processTap({ session, subject, actor, input = {}, method, knownStudent = null, now = Date.now(), startedAt = null }) {
  const t0 = startedAt || now;
  const eventId = validEventId(input.client_event_id);
  if (eventId === false) return { result: "rejected", reason: "bad_request" };

  // 1) عدم التكرار بمعرّف العملية — إعادة الطلب ترجع النتيجة المخزنة نفسها
  if (eventId) {
    const prior = await NfcTap.findOne({ clientEventId: eventId }).lean();
    if (prior) {
      if (sid(prior.session) !== String(session._id)) return { result: "rejected", reason: "event_id_conflict" };
      const st = prior.user ? await User.findById(prior.user).select("name").lean() : null;
      return {
        result: prior.result, reason: prior.reason, flags: prior.flags || [], replayed: true,
        student: st ? { _id: String(st._id), name: st.name } : null
      };
    }
  }

  const flags = [];
  const direction = input.direction === "out" ? "out" : "in";
  const clientTime = input.client_tapped_at ? new Date(input.client_tapped_at) : null;
  const clientMs = clientTime && !Number.isNaN(clientTime.getTime()) ? clientTime.getTime() : null;

  const base = {
    session: session._id, method, direction,
    clientTappedAt: clientMs ? new Date(clientMs) : null,
    receivedAt: new Date(now),
    recordedBy: actor || null,
    clientEventId: eventId || null
  };
  const reject = async (reason, extra = {}, studentView = null) => {
    try { await NfcTap.create({ ...base, latencyMs: Date.now() - t0, ...extra, result: "rejected", reason, flags }); }
    catch (e) { if (e?.code !== 11000) throw e; }
    return { result: "rejected", reason, flags, student: studentView };
  };

  // 2) نافذة الجلسة
  if (method === "offline_sync") {
    flags.push("offline");
    const effective = clientMs ?? now;
    if (effective > now + 2 * 60 * 1000) return reject("bad_client_time");
    const opened = new Date(session.openedAt).getTime() - 60 * 1000;
    const closed = new Date(session.closedAt || session.closesAt).getTime() + 60 * 1000;
    if (session.status === "approved" || effective < opened || effective > closed) return reject("session_closed");
  } else {
    if (!sessionIsLive(session, now)) return reject("session_closed");
    if (clientMs && Math.abs(now - clientMs) > CLOCK_SKEW_MS) flags.push("clock_skew");
  }
  if (direction === "out" && session.mode !== "entry_exit") return reject("wrong_direction");

  // 3) هوية الطالب: من البطاقة أو من الحساب (QR)
  let student = null, card = null;
  if (knownStudent) {
    student = knownStudent;
  } else {
    let uid = null;
    if (input.sun) {
      const s = await nfcSun.check(input.sun, { mode: method === "offline_sync" ? "offline" : "strict" });
      flags.push(...s.flags);
      if (!s.ok) return reject(s.reason, s.card ? { card: s.card._id, user: s.card.user } : (s.uid ? { uidSuffix: nfc.uidSuffix(s.uid) } : {}));
      uid = s.uid;
    } else if (input.token) {
      const v = nfc.verifyCardToken(input.token);
      if (!v) return reject("invalid_signature");
      uid = v.uid;
    } else {
      uid = nfc.normalizeUid(input.uid);
      if (!uid) return reject("bad_uid");
    }
    card = await NfcCard.findOne({ uid }).lean();
    if (!card) return reject("unknown_card", { uidSuffix: nfc.uidSuffix(uid) });
    const effective = method === "offline_sync" && clientMs ? clientMs : now;
    if (card.status === "suspended") return reject("suspended", { card: card._id, user: card.user });
    if (card.status === "lost") return reject("lost", { card: card._id, user: card.user });
    if (card.status === "expired" || (card.expiresAt && new Date(card.expiresAt).getTime() < effective)) {
      return reject("expired", { card: card._id, user: card.user });
    }
    student = await User.findById(card.user).select("name studentId batch roles isActive isPendingRegistration photoAt").lean();
    if (!student || student.isActive === false || student.isPendingRegistration === true) {
      return reject("inactive_account", { card: card._id, user: card.user });
    }
  }
  // الصورة تظهر للدكتور عند المسح: إعارة البطاقة تنكشف بنظرة
  const studentView = { _id: String(student._id), name: student.name, studentId: student.studentId || null, photo: photos.photoUrl(student) };
  if (!isEnrolled(student, subject)) {
    return reject("not_enrolled", { card: card?._id || null, user: student._id }, studentView);
  }

  // 4) مرة واحدة لكل طالب واتجاه في الجلسة
  const recordDuplicate = async () => {
    try {
      await NfcTap.create({ ...base, latencyMs: Date.now() - t0, card: card?._id || null, user: student._id, result: "duplicate", reason: "duplicate", flags });
    } catch (e) { if (e?.code !== 11000) throw e; }
    return { result: "duplicate", reason: "duplicate", flags, student: studentView };
  };
  const already = await NfcTap.findOne({ session: session._id, user: student._id, direction, result: "accepted" }).select("_id").lean();
  if (already) return recordDuplicate();

  // 5) تنبيه (لا منع): بطاقات كثيرة مختلفة خلال ثوانٍ من الجهاز نفسه
  if (method === "nfc" && actor) {
    const recent = await NfcTap.countDocuments({
      session: session._id, recordedBy: actor, result: "accepted",
      receivedAt: { $gte: new Date(now - BURST_WINDOW_MS) }
    });
    if (recent >= BURST_COUNT) flags.push("burst");
  }
  if (method === "qr") flags.push("qr");

  try {
    await NfcTap.create({ ...base, latencyMs: Date.now() - t0, card: card?._id || null, user: student._id, result: "accepted", reason: null, flags });
  } catch (e) {
    if (e?.code === 11000) return recordDuplicate(); // سباق بين طلبين — الفهرس الفريد حسم
    throw e;
  }
  return { result: "accepted", reason: null, flags, student: studentView };
}

/**
 * يبني كشف الجلسة: لكل طالب مسجل في المادة حالته النهائية ومصدرها.
 * حاضر = تسجيل دخول مقبول (وخروج أيضاً في وضع الدخول والخروج)، والتعديل
 * اليدوي للدكتور يغلب ما سواه.
 */
function buildRoster(session, students, taps) {
  const byUser = new Map();
  for (const t of taps) {
    if (t.result !== "accepted" || !t.user) continue;
    const k = sid(t.user);
    const e = byUser.get(k) || {};
    e[t.direction || "in"] = t;
    byUser.set(k, e);
  }
  const manual = new Map();
  for (const m of session.manual || []) manual.set(sid(m.user), m);

  return students.map(s => {
    const k = String(s._id);
    const e = byUser.get(k) || {};
    const tapPresent = session.mode === "entry_exit" ? Boolean(e.in && e.out) : Boolean(e.in);
    const m = manual.get(k);
    const status = m ? m.status : (tapPresent ? "present" : "absent");
    const first = e.in || e.out || null;
    return {
      _id: k,
      name: s.name,
      studentId: s.studentId || null,
      status,
      source: m ? "manual" : (first ? first.method : null),
      inAt: e.in ? e.in.receivedAt : null,
      outAt: e.out ? e.out.receivedAt : null,
      partial: session.mode === "entry_exit" && Boolean(e.in) !== Boolean(e.out),
      flags: [...new Set([...(e.in?.flags || []), ...(e.out?.flags || [])])],
      manualNote: m ? (m.note || "") : null
    };
  });
}

/* حاضر بالبطاقة في المحاضرة ولا دخول له من البوابة ذلك اليوم: إشارة مراجعة لا حكم.
   لا نعلّم أحداً إن لم تعمل البوابة ذلك اليوم (عطل أو لا بوابة أصلاً). التسجيل اليدوي مستثنى. */
async function markNoGateEntry(session, roster) {
  const tapped = roster.filter(r => r.inAt && r.source && r.source !== "manual");
  if (!tapped.length) return;
  try {
    const { operating, entered } = await gate.gateEntriesOn(session.date, tapped.map(r => r._id));
    if (!operating) return;
    for (const r of tapped) if (!entered.has(r._id)) r.flags.push("no_gate_entry");
  } catch (e) { console.error("[NFC] gate cross-check failed:", e.message); }
}

async function sessionPayload(session, subject) {
  const students = await enrolledStudents(subject);
  const taps = await NfcTap.find({ session: session._id }).sort({ receivedAt: -1 }).lean();
  const roster = buildRoster(session, students, taps);
  await markNoGateEntry(session, roster);
  const present = roster.filter(r => r.status === "present").length;
  const rejected = taps.filter(t => t.result === "rejected");
  const names = new Map(students.map(s => [String(s._id), s.name]));
  return {
    session: {
      _id: String(session._id),
      subject: { _id: sid(subject?._id || session.subject), name: subject?.name || "" },
      date: session.date,
      status: session.status,
      live: sessionIsLive(session),
      mode: session.mode,
      allowQr: session.allowQr,
      openedAt: session.openedAt,
      closesAt: session.closesAt,
      closedAt: session.closedAt,
      approvedAt: session.approvedAt
    },
    counts: {
      enrolled: roster.length,
      present,
      absent: roster.length - present,
      rejected: rejected.length,
      flagged: roster.filter(r => r.flags.length).length
    },
    roster,
    rejections: rejected.slice(0, 50).map(t => ({
      at: t.receivedAt,
      reason: t.reason,
      message: REASON_AR[t.reason] || t.reason,
      student: t.user ? (names.get(sid(t.user)) || null) : null,
      uidSuffix: t.uidSuffix || null,
      method: t.method
    }))
  };
}

/* ════════════════════════ NTAG 424: التحقق العام والتهيئة ════════════════════════ */
// صفحة التحقق العامة (card.html): من يلمس البطاقة بهاتفه يرى "أصلية" والاسم الأول والدفعة
// والصلاحية فقط — لا صورة ولا رقم جامعي. الرابط المنسوخ يظهر "نسخة".
const sunViewLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `sunv:${req.ip}`,
  handler: (req, res) => res.status(429).json({ success: false, message: "محاولات كثيرة، انتظر دقيقة" }),
  validate: { ip: false, default: false }
});
router.get("/sun/verify", sunViewLimiter, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const s = await nfcSun.check({ picc_data: req.query.picc_data, cmac: req.query.cmac }, { mode: "view" });
    if (!s.ok) {
      const status = s.reason === "sun_replay" ? "copied" : s.reason === "sun_disabled" ? "unavailable" : "invalid";
      return success(res, { status });
    }
    if (!s.card) return success(res, { status: "unregistered" });
    const user = await User.findById(s.card.user).select("name batch isActive").lean();
    let batch = null;
    if (user?.batch && isId(user.batch)) {
      try { batch = (await mongoose.model("Batch").findById(user.batch).select("name").lean())?.name || null; } catch { /* اختياري */ }
    }
    const expired = s.card.status === "expired" || (s.card.expiresAt && new Date(s.card.expiresAt).getTime() < Date.now());
    const cardStatus = expired ? "expired" : s.card.status;
    return success(res, {
      status: cardStatus === "active" && user?.isActive !== false ? "authentic" : "inactive",
      cardStatus,
      firstName: String(user?.name || "").trim().split(/\s+/)[0] || null,
      batch,
      validUntil: s.card.expiresAt || null,
      repeat: Boolean(s.repeat)
    });
  } catch (err) { return serverError(res, err, "NFC SUN verify"); }
});

// أداة التهيئة (قارئ USB) تطلب مفاتيح بطاقة واحدة بمعرّفها: المفتاح الرئيسي لا يغادر الخادم أبداً
const provisionLimiter = userLimiter(60 * 60 * 1000, 300, "عدد كبير من عمليات التهيئة خلال ساعة");
router.post("/ntag/provision", auth, role("dean", "admin"), provisionLimiter, async (req, res) => {
  try {
    const uid = nfc.normalizeUid(req.body?.uid);
    if (!uid || uid.length !== 14) return fail(res, "معرّف NTAG 424 من 7 بايت مطلوب", 400);
    const sets = ntag.keySets();
    const want = req.body?.mode;
    const set = want ? sets.find(s => s.mode === want) : sets[0];
    if (!set) return fail(res, "لا توجد مفاتيح NTAG مُعدّة على الخادم لهذا الوضع", 400);
    const base = (process.env.NTAG_CARD_URL || `${req.protocol}://${req.get("host")}/card.html`).replace(/^https?:\/\//i, "");
    await audit(req.user.id, "ntag.provision", "card", null, { uidSuffix: nfc.uidSuffix(uid), mode: set.mode });
    res.set("Cache-Control", "no-store");
    return success(res, {
      uid, mode: set.mode, url: base,
      keys: { k0: set.adminKey(uid).toString("hex"), k1: set.fileKey(uid).toString("hex"), k2: set.meta.toString("hex") }
    });
  } catch (err) { return serverError(res, err, "NTAG provision"); }
});

/* ════════════════════════ الحالة ════════════════════════ */
router.get("/status", auth, async (req, res) => {
  const roles = req.user.roles || [];
  return success(res, {
    enabled: true,
    canRunSessions: roles.some(r => ["doctor", "dean", "admin"].includes(r)),
    canManageCards: isAdminLike(req.user),
    isStudent: roles.includes("student") || roles.includes("leader")
  });
});

/* ════════════════════════ الجلسات (الدكتور) ════════════════════════ */

// المواد التي يستطيع المستخدم فتح جلسة لها
router.get("/subjects", auth, role("doctor", "dean", "admin"), async (req, res) => {
  try {
    const filter = isAdminLike(req.user) ? {} : { doctor: req.user.id };
    const subjects = await Subject.find(filter).select("name level batches").sort({ name: 1 }).lean();
    const batchNames = await namesById(Batch, subjects.flatMap(s => (s.batches || []).map(sid)));
    const open = await NfcSession.find({ status: "open", subject: { $in: subjects.map(s => s._id) } }).select("subject closesAt").lean();
    const openBy = new Map(open.filter(s => sessionIsLive(s)).map(s => [sid(s.subject), String(s._id)]));
    return success(res, subjects.map(s => ({
      _id: String(s._id), name: s.name, level: s.level,
      batches: (s.batches || []).map(b => batchNames.get(sid(b))).filter(Boolean),
      openSession: openBy.get(String(s._id)) || null
    })));
  } catch (err) { return serverError(res, err, "NFC subjects"); }
});

router.get("/sessions", auth, role("doctor", "dean", "admin", "leader"), async (req, res) => {
  try {
    const filter = isAdminLike(req.user) ? {} : { $or: [{ doctor: req.user.id }, { delegates: req.user.id }] };
    if (["open", "closed", "approved"].includes(req.query.status)) filter.status = req.query.status;
    if (req.query.subject && isId(req.query.subject)) filter.subject = req.query.subject;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const sessions = await NfcSession.find(filter).sort({ createdAt: -1 }).limit(limit).populate("subject", "name").lean();
    return success(res, sessions.map(s => ({
      _id: String(s._id), subject: { _id: sid(s.subject), name: s.subject?.name || "" },
      date: s.date, status: s.status, live: sessionIsLive(s), mode: s.mode,
      openedAt: s.openedAt, closesAt: s.closesAt, approvedAt: s.approvedAt
    })));
  } catch (err) { return serverError(res, err, "NFC sessions list"); }
});

router.post("/sessions", auth, role("doctor", "dean", "admin"), async (req, res) => {
  try {
    const { subject_id, lecture_id, duration_minutes, closes_at, mode, allow_qr, delegates } = req.body || {};
    if (!isId(subject_id)) return fail(res, "اختر المادة", 400);
    const subject = await Subject.findById(subject_id).select("name doctor batches").lean();
    if (!subject) return notFound(res, "المادة غير موجودة");
    if (!isAdminLike(req.user) && sid(subject.doctor) !== String(req.user.id)) {
      return fail(res, "يمكنك فتح جلسات لموادك فقط", 403);
    }
    if (mode !== undefined && !["entry", "entry_exit"].includes(mode)) return fail(res, "وضع الجلسة غير صالح", 400);

    const now = Date.now();
    let closesAt;
    if (closes_at) {
      closesAt = new Date(closes_at);
      if (Number.isNaN(closesAt.getTime())) return fail(res, "وقت الإغلاق غير صالح", 400);
    } else {
      const minutes = Number(duration_minutes ?? 15);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) return fail(res, "المدة بين 1 و240 دقيقة", 400);
      closesAt = new Date(now + minutes * 60 * 1000);
    }
    if (closesAt.getTime() <= now || closesAt.getTime() > now + 240 * 60 * 1000) {
      return fail(res, "وقت الإغلاق يجب أن يكون خلال الساعات الأربع القادمة", 400);
    }

    // جلسة مفتوحة واحدة لكل مادة
    const existing = await NfcSession.find({ subject: subject_id, status: "open" }).lean();
    const live = existing.find(s => sessionIsLive(s, now));
    if (live) return fail(res, "توجد جلسة مفتوحة لهذه المادة بالفعل", 409, { sessionId: String(live._id) });
    for (const stale of existing) {
      await NfcSession.updateOne({ _id: stale._id }, { $set: { status: "closed", closedAt: stale.closesAt } });
    }

    // التفويض: ليدر من دفعات المادة فقط
    let delegateIds = [];
    if (Array.isArray(delegates) && delegates.length) {
      const ids = delegates.filter(isId).slice(0, 5);
      const leaders = await User.find({ _id: { $in: ids }, roles: { $in: ["leader"] }, isActive: true }).select("batch").lean();
      delegateIds = leaders.filter(l => isEnrolled(l, subject)).map(l => l._id);
    }

    const session = await NfcSession.create({
      subject: subject_id,
      lecture: isId(lecture_id) ? lecture_id : null,
      doctor: req.user.id,
      date: nfc.collegeDate(new Date(now)),
      openedAt: new Date(now),
      closesAt,
      mode: mode || "entry",
      allowQr: allow_qr !== false,
      delegates: delegateIds
    });
    await audit(req.user.id, "session.open", "session", session._id, { subject: subject_id, closesAt, mode: session.mode });
    return success(res, await sessionPayload(session, subject), "تم فتح جلسة الحضور", 201);
  } catch (err) { return serverError(res, err, "NFC open session"); }
});

router.get("/sessions/:id", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    return success(res, await sessionPayload(ctx.session, ctx.subject));
  } catch (err) { return serverError(res, err, "NFC session detail"); }
});

router.post("/sessions/:id/close", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const { session, subject } = ctx;
    if (session.status === "open") {
      session.status = "closed";
      session.closedAt = new Date();
      await session.save();
      await audit(req.user.id, "session.close", "session", session._id);
    }
    return success(res, await sessionPayload(session, subject), "أُغلقت الجلسة");
  } catch (err) { return serverError(res, err, "NFC close session"); }
});

router.post("/sessions/:id/extend", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const { session, subject } = ctx;
    if (session.status === "approved") return fail(res, "لا يمكن تمديد جلسة معتمدة", 400);
    const minutes = Number(req.body?.minutes ?? 5);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60) return fail(res, "التمديد بين 1 و60 دقيقة", 400);
    const base = Math.max(Date.now(), new Date(session.closesAt).getTime());
    session.closesAt = new Date(base + minutes * 60 * 1000);
    session.status = "open";
    session.closedAt = null;
    await session.save();
    await audit(req.user.id, "session.extend", "session", session._id, { minutes });
    return success(res, await sessionPayload(session, subject), "تم تمديد الجلسة");
  } catch (err) { return serverError(res, err, "NFC extend session"); }
});

// تعديل يدوي يسجَّل في التدقيق: present | absent | clear (إلغاء التعديل)
router.post("/sessions/:id/manual", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const { session, subject } = ctx;
    if (session.status === "approved") return fail(res, "الجلسة معتمدة — عدّل من صفحة الحضور العادية", 400);
    const { user_id, status, note } = req.body || {};
    if (!isId(user_id)) return fail(res, "اختر الطالب", 400);
    if (!["present", "absent", "clear"].includes(status)) return fail(res, "الحالة غير صالحة", 400);
    const student = await User.findById(user_id).select("name batch").lean();
    if (!student || !isEnrolled(student, subject)) return fail(res, "الطالب غير مسجل في هذه المادة", 400);

    const others = (session.manual || []).filter(m => sid(m.user) !== String(user_id));
    if (status !== "clear") {
      others.push({ user: user_id, status, by: req.user.id, note: String(note || "").slice(0, 200), at: new Date() });
    }
    session.manual = others;
    await session.save();
    await audit(req.user.id, "session.manual", "session", session._id, { user: user_id, status, note: String(note || "").slice(0, 200) });
    return success(res, await sessionPayload(session, subject), "تم التعديل");
  } catch (err) { return serverError(res, err, "NFC manual mark"); }
});

// "الصورة لا تطابق": الدكتور رأى غير صاحب البطاقة — يُعلَّم التسجيل ويُسجَّل الطالب غائباً
// (يبقى للدكتور أن يعدّل يدوياً لو أخطأ). التسجيل الأصلي لا يُحذف: دليل للمراجعة.
router.post("/sessions/:id/photo-mismatch", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const { session, subject } = ctx;
    if (session.status === "approved") return fail(res, "الجلسة معتمدة — عدّل من صفحة الحضور العادية", 400);
    const { user_id, note } = req.body || {};
    if (!isId(user_id)) return fail(res, "اختر الطالب", 400);
    const tap = await NfcTap.findOne({ session: session._id, user: user_id, result: "accepted" }).select("_id flags").lean();
    if (!tap) return notFound(res, "لا يوجد تسجيل مقبول لهذا الطالب في الجلسة");
    const cleanNote = String(note || "").slice(0, 200);
    await NfcTap.updateMany({ session: session._id, user: user_id, result: "accepted" }, { $addToSet: { flags: "photo_mismatch" } });
    const others = (session.manual || []).filter(m => sid(m.user) !== String(user_id));
    others.push({ user: user_id, status: "absent", by: req.user.id, note: cleanNote || "الصورة لا تطابق حامل البطاقة", at: new Date() });
    session.manual = others;
    await session.save();
    await audit(req.user.id, "session.photo_mismatch", "session", session._id, { user: String(user_id), tap: String(tap._id), note: cleanNote });
    return success(res, await sessionPayload(session, subject), "سُجّل عدم التطابق والطالب غائب");
  } catch (err) { return serverError(res, err, "NFC photo mismatch"); }
});

// مقاييس التجربة: سرعة القرار، المزامنة دون اتصال، الرفض، عدم تطابق الصور، وإيقاع الجلسات
router.get("/metrics", auth, role("dean", "admin"), async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const m = require("../utils/nfcMetrics");
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const manualSec = Math.min(Math.max(Number(req.query.manual_sec) || 6, 1), 60);
    return success(res, await m.compute({ days, manualSec }));
  } catch (err) { return serverError(res, err, "NFC metrics"); }
});

// الاعتماد: يغلق الجلسة ويدمج النتيجة في سجل الحضور الرسمي
router.post("/sessions/:id/approve", auth, async (req, res) => {
  let newlyAbsent = [];
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const { session, subject } = ctx;
    // المفوَّض (الليدر) يشغّل القارئ فقط — الاعتماد للدكتور أو الإدارة
    if (!isAdminLike(req.user) && sid(session.doctor) !== String(req.user.id) && sid(subject?.doctor) !== String(req.user.id)) {
      return fail(res, "الاعتماد للدكتور صاحب الجلسة فقط", 403);
    }
    if (session.status === "approved") return fail(res, "الجلسة معتمدة مسبقاً", 409);

    const payload = await sessionPayload(session, subject);
    if (!payload.roster.length) return fail(res, "لا يوجد طلاب مسجلون في دفعات هذه المادة", 400);

    const existing = await Attendance.findOne({ subject: session.subject, date: session.date }).lean();
    const prev = new Map((existing?.students || []).map(s => [sid(s.student), s.status]));
    const merged = new Map();
    for (const r of payload.roster) {
      // لا نحوّل حاضراً إلى غائب: رصد يدوي سابق لنفس اليوم يبقى كما هو، والمعذور يبقى معذوراً
      const status = r.status === "present" || prev.get(r._id) === "present" ? "present" : prev.get(r._id) === "excused" ? "excused" : "absent";
      merged.set(r._id, status);
    }
    for (const [k, v] of prev) if (!merged.has(k)) merged.set(k, v); // طلاب خارج الدفعات الحالية: كما هم
    const students = [...merged].map(([student, status]) => ({ student, status }));
    newlyAbsent = students.filter(s => s.status === "absent" && prev.get(s.student) !== "absent").map(s => s.student);

    await Attendance.findOneAndUpdate(
      { subject: session.subject, date: session.date },
      { students, recordedBy: req.user.id },
      { upsert: true, returnDocument: "after", runValidators: true }
    );
    // الأعذار المعتمدة تحوّل الغائب المعذور إلى "بعذر" فلا يُنذَر
    if (await excuses.applyToRecord(session.subject, session.date)) {
      const rec = await Attendance.findOne({ subject: session.subject, date: session.date }).lean();
      const exc = new Set((rec?.students || []).filter(s => s.status === "excused").map(s => sid(s.student)));
      newlyAbsent = newlyAbsent.filter(id => !exc.has(sid(id)));
    }

    const now = new Date();
    if (session.status === "open") session.closedAt = now;
    session.status = "approved";
    session.approvedAt = now;
    session.approvedBy = req.user.id;
    await session.save();
    await audit(req.user.id, "session.approve", "session", session._id, {
      present: payload.counts.present, absent: payload.counts.absent, date: session.date
    });
    success(res, await sessionPayload(session, subject), "اعتُمد الحضور وأُضيف إلى سجل الحضور");
  } catch (err) {
    return serverError(res, err, "NFC approve");
  }
  // تحذيرات الغياب نفسها التي يرسلها الرصد العادي — بعد الرد
  try {
    if (newlyAbsent.length) await notifyLowAttendance(req.app?.get("io"), newlyAbsent);
  } catch (e) { console.error("[NFC] absence alerts failed:", e.message); }
});

router.get("/sessions/:id/export", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const p = await sessionPayload(ctx.session, ctx.subject);
    const SRC = { nfc: "بطاقة", qr: "QR", manual: "يدوي", offline_sync: "بطاقة (دون اتصال)" };
    const cell = (v) => {
      let s = String(v ?? "");
      if (/^[=+\-@]/.test(s)) s = "'" + s; // منع حقن الصيغ في Excel
      return `"${s.replace(/"/g, '""')}"`;
    };
    const time = (d) => d ? new Date(d).toLocaleTimeString("en-GB", { timeZone: process.env.CRON_TZ || "Africa/Khartoum", hour: "2-digit", minute: "2-digit" }) : "";
    const lines = [["الاسم", "الرقم الجامعي", "الحالة", "الطريقة", "وقت الدخول", "وقت الخروج", "ملاحظات"].map(cell).join(",")];
    for (const r of p.roster) {
      lines.push([r.name, r.studentId || "", r.status === "present" ? "حاضر" : "غائب", SRC[r.source] || "",
        time(r.inAt), time(r.outAt), [r.manualNote, ...r.flags].filter(Boolean).join(" · ")].map(cell).join(","));
    }
    const fname = `attendance-${p.session.date}-${String(ctx.session._id).slice(-6)}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    return res.send("﻿" + lines.join("\r\n"));
  } catch (err) { return serverError(res, err, "NFC export"); }
});

// رمز QR الدوّار (والرمز الرقمي) — للدكتور فقط
router.get("/sessions/:id/qr", auth, async (req, res) => {
  try {
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const { session } = ctx;
    if (!session.allowQr) return fail(res, "الحضور بالـQR غير مفعّل لهذه الجلسة", 400);
    if (!sessionIsLive(session)) return fail(res, "الجلسة مغلقة", 400);
    const now = Date.now();
    const code = nfc.sessionCode(session._id);
    return success(res, {
      code,
      pin: nfc.sessionPin(session._id),
      url: `/nfc-checkin.html#${code}`,
      expiresInMs: nfc.SLOT_MS - (now % nfc.SLOT_MS)
    });
  } catch (err) { return serverError(res, err, "NFC qr"); }
});

/* ════════════════════════ التسجيل (المسح) ════════════════════════ */

router.post("/tap", auth, tapLimiter, async (req, res) => {
  try {
    const startedAt = Date.now();
    const ctx = await loadSessionFor(req, res);
    if (!ctx) return;
    const body = req.body || {};
    if (!body.uid && !body.token && !body.sun) return fail(res, "معرّف البطاقة مطلوب", 400);
    const r = await processTap({ session: ctx.session, subject: ctx.subject, actor: req.user.id, input: body, method: "nfc", startedAt });
    if (r.reason === "bad_request") return fail(res, "معرّف العملية غير صالح", 400);
    const counts = await NfcTap.countDocuments({ session: ctx.session._id, result: "accepted", direction: "in" });
    return success(res, tapView(r, { presentCount: counts }));
  } catch (err) { return serverError(res, err, "NFC tap"); }
});

// مزامنة ما سُجّل دون اتصال — كل عنصر بالقواعد نفسها، ونتيجة لكل عنصر
router.post("/tap/batch", auth, batchLimiter, async (req, res) => {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items) || !items.length) return fail(res, "لا توجد عناصر للمزامنة", 400);
    if (items.length > MAX_BATCH) return fail(res, `الحد الأقصى ${MAX_BATCH} عنصراً في الدفعة`, 400);
    const cache = new Map();
    const results = [];
    for (const item of items) {
      const out = { client_event_id: item?.client_event_id ?? null };
      try {
        const id = item?.session_id;
        if (!isId(id)) { results.push({ ...out, result: "rejected", reason: "bad_request", message: "معرّف الجلسة غير صالح" }); continue; }
        if (!item.uid && !item.token && !item.sun) { results.push({ ...out, result: "rejected", reason: "bad_request", message: "معرّف البطاقة مطلوب" }); continue; }
        if (!validEventId(item.client_event_id)) { results.push({ ...out, result: "rejected", reason: "bad_request", message: "معرّف العملية مطلوب للمزامنة" }); continue; }
        let ctx = cache.get(id);
        if (!ctx) {
          const session = await NfcSession.findById(id);
          const subject = session ? await Subject.findById(session.subject).select("name doctor batches").lean() : null;
          ctx = { session, subject, allowed: Boolean(session && canManageSession(req.user, session, subject)) };
          cache.set(id, ctx);
        }
        if (!ctx.session) { results.push({ ...out, result: "rejected", reason: "not_found", message: "الجلسة غير موجودة" }); continue; }
        if (!ctx.allowed) { results.push({ ...out, result: "rejected", reason: "forbidden", message: "لا تملك صلاحية هذه الجلسة" }); continue; }
        const r = await processTap({ session: ctx.session, subject: ctx.subject, actor: req.user.id, input: item, method: "offline_sync" });
        results.push({ ...out, ...tapView(r) });
      } catch (e) {
        console.error("[NFC] batch item failed:", e.message);
        results.push({ ...out, result: "error", reason: "server_error", message: "تعذّر معالجة هذا العنصر" });
      }
    }
    const summary = results.reduce((a, r) => { a[r.result] = (a[r.result] || 0) + 1; return a; }, {});
    return success(res, { results, summary });
  } catch (err) { return serverError(res, err, "NFC tap batch"); }
});

/* ════════════════════════ الطالب ════════════════════════ */

// الحضور بمسح QR الدكتور أو كتابة رمزه الرقمي
router.post("/checkin", auth, role("student", "leader"), checkinLimiter, async (req, res) => {
  try {
    const { code, pin, client_event_id } = req.body || {};
    const me = await User.findById(req.user.id).select("name studentId batch isActive isPendingRegistration photoAt").lean();
    if (!me || !me.batch) return fail(res, "حسابك غير مربوط بدفعة", 400);

    let session = null;
    if (code) {
      const sessionId = nfc.verifySessionCode(code);
      if (!sessionId) return fail(res, "انتهت صلاحية الرمز — امسح الرمز الحالي على شاشة الدكتور", 400, { reason: "expired_code" });
      session = await NfcSession.findById(sessionId);
    } else if (pin) {
      const open = await NfcSession.find({ status: "open", allowQr: true }).lean();
      const subjects = await Subject.find({ _id: { $in: open.map(s => s.subject) } }).select("batches").lean();
      const mine = new Set(subjects.filter(s => (s.batches || []).some(b => sid(b) === sid(me.batch))).map(s => String(s._id)));
      const hit = open.find(s => mine.has(sid(s.subject)) && sessionIsLive(s) && nfc.pinMatches(s._id, pin));
      if (!hit) return fail(res, "الرمز غير صحيح أو انتهت صلاحيته", 400, { reason: "expired_code" });
      session = await NfcSession.findById(hit._id);
    } else {
      return fail(res, "امسح رمز QR أو اكتب الرمز الرقمي", 400);
    }
    if (!session) return notFound(res, "الجلسة غير موجودة");
    if (!session.allowQr) return fail(res, "الحضور بالـQR غير مفعّل لهذه الجلسة", 400);
    const subject = await Subject.findById(session.subject).select("name doctor batches").lean();

    const r = await processTap({
      session, subject, actor: req.user.id, method: "qr", knownStudent: me,
      input: { client_event_id, client_tapped_at: new Date().toISOString() }
    });
    if (r.reason === "bad_request") return fail(res, "معرّف العملية غير صالح", 400);
    return success(res, tapView(r, { subject: subject?.name || "" }));
  } catch (err) { return serverError(res, err, "NFC checkin"); }
});

router.get("/me/open-sessions", auth, role("student", "leader"), async (req, res) => {
  try {
    const me = await User.findById(req.user.id).select("batch").lean();
    if (!me?.batch) return success(res, []);
    const open = (await NfcSession.find({ status: "open", allowQr: true }).lean()).filter(s => sessionIsLive(s));
    const subjects = await Subject.find({ _id: { $in: open.map(s => s.subject) } }).select("name batches").lean();
    const mine = new Map(subjects.filter(s => (s.batches || []).some(b => sid(b) === sid(me.batch))).map(s => [String(s._id), s.name]));
    const list = [];
    for (const s of open) {
      if (!mine.has(sid(s.subject))) continue;
      const done = await NfcTap.findOne({ session: s._id, user: req.user.id, result: "accepted" }).select("_id").lean();
      list.push({ _id: String(s._id), subject: mine.get(sid(s.subject)), closesAt: s.closesAt, checkedIn: Boolean(done) });
    }
    return success(res, list);
  } catch (err) { return serverError(res, err, "NFC my open sessions"); }
});

router.get("/me/card", auth, async (req, res) => {
  try {
    const cards = await NfcCard.find({ user: req.user.id }).sort({ createdAt: -1 }).lean();
    const card = cards.find(c => c.status === "active") || cards[0] || null;
    if (!card) return success(res, { card: null });
    const expired = card.status === "active" && card.expiresAt && new Date(card.expiresAt).getTime() < Date.now();
    return success(res, {
      card: {
        _id: String(card._id),
        uidSuffix: nfc.uidSuffix(card.uid),
        status: expired ? "expired" : card.status,
        expiresAt: card.expiresAt,
        issuedAt: card.createdAt
      }
    });
  } catch (err) { return serverError(res, err, "NFC my card"); }
});

router.post("/me/card/report-lost", auth, async (req, res) => {
  try {
    const card = await NfcCard.findOne({ user: req.user.id, status: "active" });
    if (!card) return fail(res, "لا توجد بطاقة نشطة لحسابك", 404);
    card.status = "lost";
    card.statusReason = "أبلغ الطالب عن فقدها";
    await card.save();
    await audit(req.user.id, "card.report_lost", "card", card._id, { by: "owner" });
    return success(res, { status: "lost" }, "تم إيقاف البطاقة. راجع الإدارة لاستلام بطاقة بديلة");
  } catch (err) { return serverError(res, err, "NFC report lost"); }
});

/* ════════════════════════ البطاقات (العميد والمشرف) ════════════════════════ */

function cardView(c) {
  const u = c.user && typeof c.user === "object" && c.user.name ? c.user : null;
  return {
    _id: String(c._id),
    uid: c.uid,
    status: c.status,
    statusReason: c.statusReason || null,
    cardType: c.cardType,
    studentNumber: c.studentNumber || null,
    entryYear: c.entryYear || null,
    expiresAt: c.expiresAt,
    issuedAt: c.createdAt,
    user: u ? { _id: String(u._id), name: u.name, email: u.email, studentId: u.studentId || null, batch: u.batch?.name || null, photo: photos.photoUrl(u) } : { _id: sid(c.user) }
  };
}

router.get("/cards", auth, role("dean", "admin"), async (req, res) => {
  try {
    const filter = {};
    if (["active", "suspended", "lost", "expired"].includes(req.query.status)) filter.status = req.query.status;
    if (req.query.uid) {
      const uid = nfc.normalizeUid(req.query.uid);
      if (!uid) return success(res, []);
      filter.uid = uid;
    }
    if (req.query.user && isId(req.query.user)) filter.user = req.query.user;
    const cards = await NfcCard.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    // ربط صريح بدل populate: يعمل بالطريقة نفسها في الإنتاج والاختبارات
    const userIds = [...new Set(cards.map(c => sid(c.user)).filter(Boolean))];
    const users = new Map((await User.find({ _id: { $in: userIds } }).select("name email studentId batch photoAt").lean()).map(u => [String(u._id), u]));
    const batchNames = await namesById(Batch, [...users.values()].map(u => sid(u.batch)));
    for (const c of cards) {
      const u = users.get(sid(c.user));
      if (u) c.user = { ...u, batch: u.batch ? { name: batchNames.get(sid(u.batch)) || null } : null };
    }
    let list = cards.map(cardView);
    const q = String(req.query.q || "").trim().toLowerCase();
    if (q) list = list.filter(c => [c.uid, c.user.name, c.user.email, c.user.studentId, c.studentNumber].some(v => v && String(v).toLowerCase().includes(q)));
    return success(res, list);
  } catch (err) { return serverError(res, err, "NFC cards list"); }
});

/**
 * إصدار بطاقة واحدة أو استيراد ملف. كل صف: uid + (user_id أو studentId أو email)،
 * واختيارياً entryYear و expiresAt و cardType. dryRun يتحقق دون حفظ.
 */
async function issueRow(row, actorId, { dryRun }) {
  const uid = nfc.normalizeUid(row.uid);
  if (!uid) return { ok: false, error: "معرّف البطاقة غير صالح (hex من 8 أو 14 أو 20 خانة)" };

  let user = null;
  const studentNumber = row.studentId || row.student_number ? String(row.studentId || row.student_number).trim().toUpperCase() : null;
  if (row.user_id && isId(row.user_id)) user = await User.findById(row.user_id).select("name email studentId roles batch isActive").lean();
  else if (studentNumber) user = await User.findOne({ studentId: studentNumber }).select("name email studentId roles batch isActive").lean();
  if (!user && row.email) user = await User.findOne({ email: String(row.email).trim().toLowerCase() }).select("name email studentId roles batch isActive").lean();
  if (!user) return { ok: false, error: "لم يُعثر على الطالب (تحقق من البريد أو الرقم الجامعي)" };
  if (!(user.roles || []).some(r => r === "student" || r === "leader")) return { ok: false, error: "الحساب ليس حساب طالب" };

  const uidTaken = await NfcCard.findOne({ uid }).select("user status").lean();
  if (uidTaken) {
    return { ok: false, error: sid(uidTaken.user) === String(user._id) ? "هذه البطاقة مسجلة لهذا الطالب مسبقاً" : "هذه البطاقة مسجلة لطالب آخر" };
  }
  const hasActive = await NfcCard.findOne({ user: user._id, status: "active" }).select("_id").lean();
  if (hasActive) return { ok: false, error: "للطالب بطاقة نشطة — استخدم «استبدال» بدلاً من الإصدار" };

  let expiresAt = null;
  if (row.expiresAt || row.expires_at) {
    expiresAt = new Date(row.expiresAt || row.expires_at);
    if (Number.isNaN(expiresAt.getTime())) return { ok: false, error: "تاريخ الانتهاء غير صالح" };
  }
  const entryYear = row.entryYear || row.entry_year ? Number(row.entryYear || row.entry_year) : null;
  if (entryYear !== null && (!Number.isInteger(entryYear) || entryYear < 1990 || entryYear > 2100)) {
    return { ok: false, error: "سنة الالتحاق غير صالحة" };
  }
  if (studentNumber && user.studentId && user.studentId !== studentNumber) {
    return { ok: false, error: `الرقم الجامعي في الملف (${studentNumber}) يخالف المسجل للطالب (${user.studentId})` };
  }
  const cardType = ["classic", "ntag", "ntag424", "other"].includes(row.cardType || row.card_type) ? (row.cardType || row.card_type) : "classic";
  if (dryRun) return { ok: true, user: { _id: String(user._id), name: user.name } };

  const card = await NfcCard.create({
    uid, user: user._id, studentNumber: studentNumber || user.studentId || null, entryYear, expiresAt,
    cardType, issuedBy: actorId, status: "active", keyId: null
  });
  // الرقم الجامعي من الملف يُكمل حساب الطالب إن لم يكن مسجلاً (لا يستبدل قيمة قائمة)
  if (studentNumber && !user.studentId) {
    const clash = await User.findOne({ studentId: studentNumber, _id: { $ne: user._id } }).select("_id").lean();
    if (!clash) await User.updateOne({ _id: user._id }, { $set: { studentId: studentNumber } });
  }
  await audit(actorId, "card.issue", "card", card._id, { user: String(user._id), uidSuffix: nfc.uidSuffix(uid) });
  return { ok: true, cardId: String(card._id), user: { _id: String(user._id), name: user.name } };
}

router.post("/cards/issue", auth, role("dean", "admin"), async (req, res) => {
  try {
    const r = await issueRow(req.body || {}, req.user.id, { dryRun: false });
    if (!r.ok) return fail(res, r.error, 400);
    return success(res, r, `تم ربط البطاقة بـ ${r.user.name}`, 201);
  } catch (err) {
    if (err?.code === 11000) return fail(res, "البطاقة أو الطالب مرتبط ببطاقة نشطة مسبقاً", 409);
    return serverError(res, err, "NFC issue card");
  }
});

router.post("/cards/import", auth, role("dean", "admin"), async (req, res) => {
  try {
    const rows = req.body?.rows;
    const dryRun = req.body?.dryRun !== false;
    if (!Array.isArray(rows) || !rows.length) return fail(res, "الملف فارغ", 400);
    if (rows.length > MAX_IMPORT) return fail(res, `الحد الأقصى ${MAX_IMPORT} صف في المرة`, 400);
    const seenUid = new Set();
    const results = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const uid = nfc.normalizeUid(row.uid);
      if (uid && seenUid.has(uid)) { results.push({ row: i + 1, ok: false, error: "معرّف مكرر داخل الملف" }); continue; }
      if (uid) seenUid.add(uid);
      try {
        results.push({ row: i + 1, ...(await issueRow(row, req.user.id, { dryRun })) });
      } catch (e) {
        results.push({ row: i + 1, ok: false, error: e?.code === 11000 ? "تعارض مع بطاقة قائمة" : "خطأ غير متوقع" });
      }
    }
    const ok = results.filter(r => r.ok).length;
    if (!dryRun) await audit(req.user.id, "card.import", "card", null, { rows: rows.length, ok });
    return success(res, { dryRun, total: rows.length, ok, failed: rows.length - ok, results });
  } catch (err) { return serverError(res, err, "NFC import cards"); }
});

router.post("/cards/:id/status", auth, role("dean", "admin"), async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const { status, reason } = req.body || {};
    if (!["active", "suspended", "lost", "expired"].includes(status)) return fail(res, "الحالة غير صالحة", 400);
    const card = await NfcCard.findById(req.params.id);
    if (!card) return notFound(res, "البطاقة غير موجودة");
    if (status === "active" && card.status !== "active") {
      const other = await NfcCard.findOne({ user: card.user, status: "active", _id: { $ne: card._id } }).select("_id").lean();
      if (other) return fail(res, "للطالب بطاقة نشطة أخرى — أوقفها أولاً", 409);
    }
    const from = card.status;
    card.status = status;
    card.statusReason = String(reason || "").slice(0, 200) || null;
    await card.save();
    await audit(req.user.id, "card.status", "card", card._id, { from, to: status, reason: card.statusReason });
    return success(res, cardView(card.toObject ? card.toObject() : card), "تم تحديث حالة البطاقة");
  } catch (err) { return serverError(res, err, "NFC card status"); }
});

// استبدال بطاقة مفقودة: القديمة تُعلَّم مفقودة والجديدة تُصدر للطالب نفسه
router.post("/cards/:id/replace", auth, role("dean", "admin"), async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const uid = nfc.normalizeUid(req.body?.uid);
    if (!uid) return fail(res, "معرّف البطاقة الجديدة غير صالح", 400);
    const old = await NfcCard.findById(req.params.id);
    if (!old) return notFound(res, "البطاقة غير موجودة");
    if (await NfcCard.findOne({ uid }).select("_id").lean()) return fail(res, "البطاقة الجديدة مسجلة مسبقاً", 409);
    const from = old.status;
    if (old.status === "active") old.status = "lost";
    old.statusReason = old.statusReason || "استُبدلت ببطاقة جديدة";
    await old.save();
    const card = await NfcCard.create({
      uid, user: old.user, studentNumber: old.studentNumber, entryYear: old.entryYear,
      expiresAt: old.expiresAt, cardType: req.body?.cardType || old.cardType, issuedBy: req.user.id, status: "active"
    });
    old.replacedBy = card._id;
    await old.save();
    await audit(req.user.id, "card.replace", "card", old._id, { from, newCard: String(card._id), uidSuffix: nfc.uidSuffix(uid) });
    return success(res, { oldId: String(old._id), newId: String(card._id) }, "تم استبدال البطاقة", 201);
  } catch (err) {
    if (err?.code === 11000) return fail(res, "تعارض مع بطاقة قائمة", 409);
    return serverError(res, err, "NFC replace card");
  }
});

/* ═══════════════ صور الهوية ═══════════════ */
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: photos.MAX_BYTES, files: 2 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png)$/.test(file.mimetype))
}).fields([{ name: "photo", maxCount: 1 }, { name: "small", maxCount: 1 }]);

/* رفع صور الدفعة دفعة واحدة: كل ملف باسم الرقم الجامعي (IT21-0457.jpg).
   الواجهة تفحص الأسماء أولاً (match) ثم ترفع على دفعات صغيرة (bulk) مع شريط تقدّم. */
const BULK_MAX_FILES = 10;
const BULK_MAX_NAMES = 1500;
const normSid = (s) => String(s || "").trim().toUpperCase().replace(/\s+/g, "");
// "IT21-0457.jpg" و"it21-0457 (1).JPG" → IT21-0457
function sidFromFilename(name) {
  const base = String(name || "").split(/[\/]/).pop().replace(/\.[a-z0-9]{2,5}$/i, "").replace(/\s*\(\d+\)$/, "");
  const sid = normSid(base);
  return /^[A-Z0-9][A-Z0-9_.\-]{1,39}$/.test(sid) ? sid : null;
}
async function studentsBySid(sids) {
  const uniq = [...new Set(sids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const variants = [...new Set(uniq.flatMap(s => [s, s.toLowerCase()]))];
  const users = await User.find({ studentId: { $in: variants }, deletedAt: null }).select("name studentId photoAt").lean();
  const map = new Map(); // sid → user | "ambiguous"
  for (const u of users) {
    const k = normSid(u.studentId);
    map.set(k, map.has(k) ? "ambiguous" : u);
  }
  return map;
}
function matchView(name, sid, hit, seen) {
  if (!sid) return { name, studentId: null, status: "bad_name" };
  if (seen.has(sid)) return { name, studentId: sid, status: "duplicate_file" };
  seen.add(sid);
  if (!hit) return { name, studentId: sid, status: "not_found" };
  if (hit === "ambiguous") return { name, studentId: sid, status: "ambiguous" };
  return { name, studentId: sid, status: "ok", user: { _id: String(hit._id), name: hit.name, hasPhoto: Boolean(hit.photoAt) } };
}

router.post("/photos/bulk/match", auth, role("dean", "admin"), async (req, res) => {
  try {
    const names = Array.isArray(req.body?.names) ? req.body.names.map(String) : null;
    if (!names || !names.length) return fail(res, "أرسل أسماء الملفات", 400);
    if (names.length > BULK_MAX_NAMES) return fail(res, `الحد الأقصى ${BULK_MAX_NAMES} صورة في المرة`, 400);
    const sids = names.map(sidFromFilename);
    const map = await studentsBySid(sids);
    const seen = new Set();
    const rows = names.map((n, i) => matchView(n, sids[i], map.get(sids[i]), seen));
    const count = (st) => rows.filter(r => r.status === st).length;
    return success(res, {
      rows,
      ok: count("ok"),
      replacing: rows.filter(r => r.status === "ok" && r.user.hasPhoto).length,
      problems: rows.length - count("ok")
    });
  } catch (err) { return serverError(res, err, "NFC photos match"); }
});

const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: photos.MAX_BYTES, files: BULK_MAX_FILES * 2 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png)$/.test(file.mimetype))
}).fields([{ name: "photos", maxCount: BULK_MAX_FILES }, { name: "small", maxCount: BULK_MAX_FILES }]);

router.post("/photos/bulk", auth, role("dean", "admin"), (req, res, next) => bulkUpload(req, res, (err) => {
  if (err) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "إحدى الصور أكبر من 6MB"
      : (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") ? `الحد ${BULK_MAX_FILES} صور في الطلب` : "تعذّر استلام الصور";
    return fail(res, msg, 400);
  }
  next();
}), async (req, res) => {
  try {
    const files = req.files?.photos || [];
    if (!files.length) return fail(res, "أرفق صوراً JPG أو PNG", 400);
    // النسخة الصغيرة الجاهزة لكل صورة (إن أرسلها المتصفح) مربوطة باسم الملف
    const smallOf = new Map((req.files?.small || []).map(f => [f.originalname, f.buffer]));
    const sids = files.map(f => sidFromFilename(f.originalname));
    const map = await studentsBySid(sids);
    const seen = new Set();
    const results = [];
    let saved = 0;
    // واحدة تلو الأخرى: معالجة الصور تستهلك ذاكرة، والخادم مشترك
    for (let i = 0; i < files.length; i++) {
      const r = matchView(files[i].originalname, sids[i], map.get(sids[i]), seen);
      if (r.status === "ok") {
        try {
          await photos.savePrepared(r.user._id, files[i].buffer, smallOf.get(files[i].originalname));
          await User.updateOne({ _id: r.user._id }, { $set: { photoAt: new Date() } });
          saved += 1;
        } catch (e) {
          if (e?.status !== 400) throw e;
          Object.assign(r, { status: "bad_image", message: e.message });
        }
      }
      results.push(r);
    }
    if (saved) {
      gate.clearCardCache();
      await audit(req.user.id, "photo.bulk", "user", null, { saved, files: files.length });
    }
    return success(res, { saved, results });
  } catch (err) { return serverError(res, err, "NFC photos bulk"); }
});

// العميد/المسؤول يرفع صورة الطالب (من الكاميرا أو ملف). الطالب لا يملك تغيير صورته
router.post("/photos/:userId", auth, role("dean", "admin"), (req, res, next) => photoUpload(req, res, (err) => {
  if (err) return fail(res, err.code === "LIMIT_FILE_SIZE" ? "حجم الصورة أكبر من 6MB" : "تعذّر استلام الصورة", 400);
  next();
}), async (req, res) => {
  try {
    if (!isId(req.params.userId)) return fail(res, "معرّف غير صالح", 400);
    const main = req.files?.photo?.[0];
    if (!main) return fail(res, "أرفق صورة JPG أو PNG", 400);
    const user = await User.findOne({ _id: req.params.userId, deletedAt: null }).select("_id name").lean();
    if (!user) return notFound(res, "المستخدم غير موجود");
    await photos.savePrepared(user._id, main.buffer, req.files?.small?.[0]?.buffer);
    const photoAt = new Date();
    await User.updateOne({ _id: user._id }, { $set: { photoAt } });
    gate.clearCardCache();
    await audit(req.user.id, "photo.set", "user", user._id, {});
    return success(res, { photo: photos.photoUrl({ _id: user._id, photoAt }) }, "تم حفظ الصورة");
  } catch (err) {
    if (err?.status === 400) return fail(res, err.message, 400);
    return serverError(res, err, "NFC photo upload");
  }
});

router.delete("/photos/:userId", auth, role("dean", "admin"), async (req, res) => {
  try {
    if (!isId(req.params.userId)) return fail(res, "معرّف غير صالح", 400);
    photos.removePhoto(req.params.userId);
    await User.updateOne({ _id: req.params.userId }, { $set: { photoAt: null } });
    gate.clearCardCache();
    await audit(req.user.id, "photo.remove", "user", req.params.userId, {});
    return success(res, null, "تم حذف الصورة");
  } catch (err) { return serverError(res, err, "NFC photo remove"); }
});

// رابط موقّع قصير العمر: يعمل في <img> وفي قارئ ESP32 بلا ترويسات مصادقة
router.get("/photo/:id", (req, res) => {
  const v = photos.verifyUrl(req.params.id, req.query);
  if (!v) return res.status(404).end();
  res.set("Cache-Control", `private, max-age=${v.maxAge}`);
  res.set("X-Content-Type-Options", "nosniff");
  res.type("jpg");
  return res.sendFile(v.file, (err) => { if (err && !res.headersSent) res.status(404).end(); });
});

// الرمز الموقّع لكتابته على بطاقة NTAG (سجل NDEF نصي)
router.get("/cards/:id/token", auth, role("dean", "admin"), async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const card = await NfcCard.findById(req.params.id).lean();
    if (!card) return notFound(res, "البطاقة غير موجودة");
    return success(res, { token: nfc.signCardToken(card.uid) });
  } catch (err) { return serverError(res, err, "NFC card token"); }
});

router.get("/audit", auth, role("dean", "admin"), async (req, res) => {
  try {
    const filter = {};
    if (req.query.entity) filter.entity = String(req.query.entity);
    if (req.query.entityId) filter.entityId = String(req.query.entityId);
    const items = await NfcAudit.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    const actors = await namesById(User, items.map(a => sid(a.actor)));
    return success(res, items.map(a => ({ at: a.createdAt, actor: actors.get(sid(a.actor)) || null, action: a.action, entity: a.entity, entityId: a.entityId, meta: a.meta })));
  } catch (err) { return serverError(res, err, "NFC audit"); }
});

/* ───────────── البوابة والقارئات الثابتة (المرحلة الثانية) ───────────── */
router.use(require("./nfc-gate.routes.js"));

router._internals = { processTap, buildRoster, REASON_AR };
module.exports = router;
