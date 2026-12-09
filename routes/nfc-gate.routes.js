/**
 * /api/nfc — البوابة والقارئات الثابتة (المرحلة الثانية، تجريبية).
 * يُركَّب داخل nfc.routes.js بعد مفتاح التشغيل، فيرد 404 حين تكون الميزة مطفأة.
 *
 * مسارات الجهاز (ESP32) — مفتاح القارئ في الترويسة X-Reader-Key لا في الرابط:
 *   POST /gate/check       فحص بطاقة: سماح أو رفض (الهدف < 300ms)
 *   GET  /gate/allowlist   قائمة السماح المؤقتة للعمل دون اتصال (?etag= لتجنب إعادة الإرسال)
 *   POST /gate/events      رفع أحداث سُجّلت أثناء انقطاع الشبكة (حتى 500)
 *   POST /gate/heartbeat   نبضة: إصدار البرنامج وطول طابور الانتظار
 *
 * مسارات الإدارة (العميد والمشرف):
 *   GET/POST /readers, PATCH /readers/:id, POST /readers/:id/rotate-key
 *   POST /readers/:id/kiosk-check   الهاتف كقارئ بوابة (العميد، أو بوّاب مُسنَد لهذا القارئ)
 *   GET  /gate/operators            حسابات البوّابين لإسنادها للقارئات
 *
 * مسارات البوّاب (دور gate): GET /gate/my-readers فقط، ثم kiosk-check على قارئاته.
 *   GET  /gate/events, GET /gate/summary, GET /gate/no-entry?date=  (حضور محاضرة بلا دخول من البوابة)
 */
const router = require("express").Router();
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");

const auth = require("../middleware/auth.middleware");
const role = require("../middleware/role.middleware");
const { success, fail, notFound, serverError } = require("../utils/response");
const nfc = require("../utils/nfc");
const gate = require("../utils/nfcGate");
const photos = require("../utils/nfcPhoto");

const User = require("../models/User");
const NfcReader = require("../models/NfcReader");
const Batch = require("../models/Batch");
const NfcGateEvent = require("../models/NfcGateEvent");
const NfcAudit = require("../models/NfcAudit");
const nfcSun = require("../utils/nfcSun");

/**
 * القرار مع دعم NTAG 424 SUN: الرابط الموقّع يُتحقق منه أولاً (وعدّاده يتقدم)،
 * ثم يكمل القرار العادي بمعرّف البطاقة الأصلي المستخرج منه.
 */
async function decideWithSun(reader, { uid, token, direction, sun }, { mode = "strict", at, now } = {}) {
  if (!sun) return gate.decide({ reader, uid, token, direction, at, now });
  const s = await nfcSun.check(sun, { mode });
  if (s.ok) {
    // أول رابط موقّع لبطاقة كانت مسجلة بنوع آخر: صارت 424، فلا تبقى في الذاكرة المؤقتة بنوعها القديم
    if (s.card && s.card.cardType !== "ntag424") gate.clearCardCache();
    const r = await gate.decide({ reader, uid: s.uid, direction, at, now, sunVerified: true });
    return { ...r, sunFlags: s.flags };
  }
  const dir = reader.direction === "in" || reader.direction === "out" ? reader.direction : (direction === "out" ? "out" : "in");
  return { decision: "deny", reason: s.reason, direction: dir, uid: s.uid || null, card: s.card || null, user: null, alert: s.reason !== "sun_disabled", sunFlags: s.flags };
}
const NfcSession = require("../models/NfcSession");
const NfcTap = require("../models/NfcTap");
const Subject = require("../models/Subject");

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[a-f0-9]{24}$/i.test(String(v));
const sid = (v) => (v && v._id ? String(v._id) : v ? String(v) : "");
const ROLES = ["student", "leader", "doctor", "dean", "admin"];
const MAX_OFFLINE_EVENTS = 500;

async function audit(actor, action, entityId, meta = {}) {
  try {
    await NfcAudit.create({ actor: actor || null, action, entity: "reader", entityId: entityId ? String(entityId) : null, meta });
  } catch (e) { console.error("[NFC gate] audit failed:", e.message); }
}

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";

/* ───────────── مصادقة القارئ ───────────── */
const readerLimiter = rateLimit({
  windowMs: 60 * 1000, max: 240,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `nfcr:${gate.parseReaderKey(req.get("x-reader-key"))?.readerId || req.ip}`,
  handler: (req, res) => res.status(429).json({ success: false, message: "طلبات كثيرة من القارئ" }),
  validate: { ip: false, default: false }
});

const seenAt = new Map(); // readerId → آخر تحديث لـ lastSeenAt (نكتب مرة كل 30 ثانية على الأكثر)
async function touchReader(reader, req, extra = {}) {
  const now = Date.now();
  const last = seenAt.get(String(reader._id)) || 0;
  if (now - last < 30 * 1000 && !Object.keys(extra).length) return;
  seenAt.set(String(reader._id), now);
  try {
    await NfcReader.updateOne({ _id: reader._id }, { $set: { lastSeenAt: new Date(now), lastIp: req.ip || null, ...extra } });
  } catch (e) { console.error("[NFC gate] touch failed:", e.message); }
}

async function readerAuth(req, res, next) {
  try {
    const key = gate.parseReaderKey(req.get("x-reader-key"));
    if (!key) return fail(res, "مفتاح القارئ مفقود أو غير صالح", 401);
    const reader = await NfcReader.findById(key.readerId).lean();
    if (!reader || !gate.secretMatches(key.secret, reader.keyHash)) return fail(res, "مفتاح القارئ غير صحيح", 401);
    req.reader = reader;
    return next();
  } catch (err) { return serverError(res, err, "NFC reader auth"); }
}

/* ───────────── تسجيل حدث وعرضه ───────────── */
async function recordEvent(reader, r, { method, clientEventId = null, clientAt = null, latencyMs = null, flags = [], decision = null } = {}) {
  const doc = {
    reader: reader._id,
    card: r.card?._id || null,
    user: r.user?._id || r.card?.user || null,
    uid: r.reason === "unknown_card" ? r.uid : null,
    uidSuffix: r.uid ? nfc.uidSuffix(r.uid) : null,
    direction: r.direction,
    decision: decision || r.decision,
    reason: r.reason,
    method, flags: [...new Set([...flags, ...(r.sunFlags || []), ...(r.alert ? ["alert"] : [])])],
    clientEventId, clientAt, latencyMs, at: new Date()
  };
  return NfcGateEvent.create(doc);
}

function deviceView(r, started) {
  const allow = r.decision === "allow";
  return {
    decision: r.decision,
    open: allow,
    led: allow ? "green" : "red",
    reason: r.reason,
    message: allow ? `أهلاً ${firstName(r.user?.name)}`.trim() : (gate.GATE_REASON_AR[r.reason] || "مرفوض"),
    // للقارئ ذي الشاشة: صورة صغيرة (120×150) برابط موقّع — القارئ يجلبها بعد فتح الباب
    photo: r.user ? photos.photoUrl(r.user, "s") : null,
    ms: Date.now() - started
  };
}

/* ═══════════════ مسارات الجهاز ═══════════════ */

router.post("/gate/check", readerLimiter, readerAuth, async (req, res) => {
  const started = Date.now();
  try {
    const r = await decideWithSun(req.reader, req.body || {});
    const view = deviceView(r, started);
    // نرد أولاً ثم نسجّل: الباب لا ينتظر الكتابة في قاعدة البيانات
    res.json({ success: true, ...view });
    recordEvent(req.reader, r, { method: "online", latencyMs: view.ms })
      .catch(e => console.error("[NFC gate] event write failed:", e.message));
    touchReader(req.reader, req);
  } catch (err) { return serverError(res, err, "NFC gate check"); }
});

router.get("/gate/allowlist", readerLimiter, readerAuth, async (req, res) => {
  try {
    const list = await gate.buildAllowlist(req.reader);
    touchReader(req.reader, req);
    if (req.query.etag && String(req.query.etag) === list.etag) {
      return res.json({ success: true, unchanged: true, etag: list.etag });
    }
    return res.json({ success: true, unchanged: false, ttlSeconds: 6 * 3600, ...list });
  } catch (err) { return serverError(res, err, "NFC gate allowlist"); }
});

router.post("/gate/events", readerLimiter, readerAuth, async (req, res) => {
  try {
    const events = Array.isArray(req.body?.events) ? req.body.events : null;
    if (!events) return fail(res, "events مطلوبة", 400);
    if (events.length > MAX_OFFLINE_EVENTS) return fail(res, `الحد الأقصى ${MAX_OFFLINE_EVENTS} حدث في الدفعة`, 400);
    const now = Date.now();
    const results = [];
    for (const e of events) {
      const id = typeof e?.client_event_id === "string" && /^[A-Za-z0-9_\-:.]{6,64}$/.test(e.client_event_id) ? e.client_event_id : null;
      if (!id) { results.push({ client_event_id: e?.client_event_id ?? null, status: "invalid" }); continue; }
      const eventId = `${sid(req.reader._id)}:${id}`;
      if (await NfcGateEvent.findOne({ clientEventId: eventId }).select("_id").lean()) {
        results.push({ client_event_id: id, status: "duplicate" }); continue;
      }
      // وقت الحدث بتوقيت القارئ: ثوانٍ منذ 1970 أو نص ISO. نرفض المستقبل البعيد
      const raw = typeof e.at === "number" ? new Date(e.at < 1e12 ? e.at * 1000 : e.at) : new Date(e.at);
      const atMs = Number.isNaN(raw.getTime()) ? null : raw.getTime();
      const flags = ["offline"];
      if (atMs === null || atMs > now + 2 * 60 * 1000 || atMs < now - 30 * 24 * 3600 * 1000) flags.push("bad_client_time");
      const at = atMs !== null && !flags.includes("bad_client_time") ? new Date(atMs) : new Date(now);

      /* رابط 424 المحفوظ مع الحدث: يُتحقق منه بوضع offline (العدّاد الأقدم مقبول بعلامة لأن الطابور
         قد يصل بعد لمسات أحدث). القارئ فتح من قائمته المحلية، فالنسخة تنكشف هنا بعد عودة الشبكة. */
      const sun = e.sun && typeof e.sun === "object" ? e.sun : null;
      const r = await decideWithSun(req.reader, { uid: e.uid, token: e.token, direction: e.direction, sun }, { mode: "offline", at, now });
      const deviceDecision = e.decision === "allow" ? "allow" : "deny";
      // الحدث يسجّل ما حدث فعلاً عند الباب، ونعلّمه إن خالف حكم الخادم الآن
      if (deviceDecision !== r.decision) flags.push("offline_mismatch");
      try {
        await recordEvent(req.reader, r, { method: "offline", clientEventId: eventId, clientAt: at, flags, decision: deviceDecision });
        results.push({ client_event_id: id, status: "recorded", server_decision: r.decision });
      } catch (err) {
        if (err?.code === 11000) results.push({ client_event_id: id, status: "duplicate" });
        else throw err;
      }
    }
    touchReader(req.reader, req);
    return res.json({ success: true, results });
  } catch (err) { return serverError(res, err, "NFC gate events"); }
});

router.post("/gate/heartbeat", readerLimiter, readerAuth, async (req, res) => {
  try {
    const fw = String(req.body?.firmware || "").slice(0, 40) || null;
    await touchReader(req.reader, req, fw ? { firmware: fw } : { firmware: req.reader.firmware || null });
    return res.json({ success: true, active: req.reader.active, serverTime: new Date().toISOString() });
  } catch (err) { return serverError(res, err, "NFC gate heartbeat"); }
});

/* ═══════════════ مسارات الإدارة ═══════════════ */

function readerView(r, counts = {}) {
  return {
    _id: String(r._id), name: r.name, location: r.location || "", type: r.type,
    direction: r.direction, active: r.active, keyPrefix: r.keyPrefix,
    allowedRoles: r.allowedRoles?.length ? r.allowedRoles : ["student", "leader"],
    hours: r.hours && (r.hours.from || r.hours.days?.length) ? { from: r.hours.from, to: r.hours.to, days: r.hours.days || [] } : null,
    lastSeenAt: r.lastSeenAt || null, online: gate.isOnline(r), firmware: r.firmware || null,
    operators: (r.operators || []).map(String),
    today: { allow: counts.allow || 0, deny: counts.deny || 0 },
    createdAt: r.createdAt
  };
}

function readFields(body, { partial }) {
  const out = {};
  const err = (m) => ({ error: m });
  if (!partial || body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!name || name.length > 80) return err("اسم القارئ مطلوب (حتى 80 حرفاً)");
    out.name = name;
  }
  if (body.location !== undefined) out.location = String(body.location || "").trim().slice(0, 120);
  if (body.type !== undefined) {
    if (!["esp32", "phone", "usb"].includes(body.type)) return err("نوع القارئ غير صالح");
    out.type = body.type;
  }
  if (body.direction !== undefined) {
    if (!["in", "out", "both"].includes(body.direction)) return err("اتجاه القارئ غير صالح");
    out.direction = body.direction;
  }
  if (body.active !== undefined) out.active = body.active === true || body.active === "true";
  if (body.allowedRoles !== undefined) {
    const roles = Array.isArray(body.allowedRoles) ? [...new Set(body.allowedRoles)] : null;
    if (!roles || !roles.length || roles.some(r => !ROLES.includes(r))) return err("الأدوار المسموحة غير صالحة");
    out.allowedRoles = roles;
  }
  if (body.operators !== undefined) {
    const ops = Array.isArray(body.operators) ? [...new Set(body.operators.map(String))] : null;
    if (!ops || ops.length > 50 || ops.some(id => !isId(id))) return err("قائمة البوّابين غير صالحة");
    out.operators = ops;
  }
  if (body.hours !== undefined) {
    const h = body.hours || null;
    const hours = h ? { from: h.from || null, to: h.to || null, days: Array.isArray(h.days) ? h.days.map(Number) : [] } : { from: null, to: null, days: [] };
    if (!gate.validHours(hours)) return err("ساعات العمل غير صالحة (HH:MM، والأيام 0-6)");
    out.hours = hours;
  }
  return { fields: out };
}

function todayRange() {
  // بداية اليوم بتوقيت الكلية: نأخذ آخر 26 ساعة ثم نصفّي بالتاريخ المحلي
  return { since: new Date(Date.now() - 26 * 3600 * 1000), today: nfc.collegeDate() };
}

// كل معرّف في operators يجب أن يكون حساب بوّاب فعّالاً
async function checkOperators(fields) {
  if (!fields.operators || !fields.operators.length) return null;
  const n = await User.countDocuments({ _id: { $in: fields.operators }, roles: "gate", deletedAt: null });
  return n === fields.operators.length ? null : "أحد الحسابات المختارة ليس حساب بوّاب";
}

router.get("/readers", auth, role("dean", "admin"), async (req, res) => {
  try {
    const readers = await NfcReader.find({}).sort({ createdAt: 1 }).lean();
    const { since, today } = todayRange();
    const events = await NfcGateEvent.find({ at: { $gte: since } }).select("reader decision at").lean();
    const counts = {};
    for (const e of events) {
      if (nfc.collegeDate(new Date(e.at)) !== today) continue;
      const k = sid(e.reader);
      counts[k] = counts[k] || { allow: 0, deny: 0 };
      counts[k][e.decision] += 1;
    }
    return success(res, readers.map(r => readerView(r, counts[String(r._id)])));
  } catch (err) { return serverError(res, err, "NFC readers list"); }
});

router.post("/readers", auth, role("dean", "admin"), async (req, res) => {
  try {
    const { fields, error } = readFields(req.body || {}, { partial: false });
    if (error) return fail(res, error, 400);
    const opErr = await checkOperators(fields);
    if (opErr) return fail(res, opErr, 400);
    const secret = gate.newReaderSecret();
    const _id = new mongoose.Types.ObjectId();
    const reader = await NfcReader.create({
      _id, ...fields, ...gate.readerKeyFields(secret), salt: gate.newSalt(), createdBy: req.user.id
    });
    await audit(req.user.id, "reader.create", reader._id, { name: reader.name });
    // المفتاح الكامل يظهر هنا مرة واحدة فقط
    return success(res, { reader: readerView(reader.toObject ? reader.toObject() : reader), key: gate.buildReaderKey(String(_id), secret) }, "تمت إضافة القارئ", 201);
  } catch (err) { return serverError(res, err, "NFC reader create"); }
});

router.patch("/readers/:id", auth, role("dean", "admin"), async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const { fields, error } = readFields(req.body || {}, { partial: true });
    if (error) return fail(res, error, 400);
    if (!Object.keys(fields).length) return fail(res, "لا توجد تعديلات", 400);
    const opErr = await checkOperators(fields);
    if (opErr) return fail(res, opErr, 400);
    const reader = await NfcReader.findByIdAndUpdate(req.params.id, { $set: fields }, { new: true }).lean();
    if (!reader) return notFound(res, "القارئ غير موجود");
    await audit(req.user.id, "reader.update", reader._id, { fields: Object.keys(fields) });
    return success(res, readerView(reader), "تم حفظ القارئ");
  } catch (err) { return serverError(res, err, "NFC reader update"); }
});

router.post("/readers/:id/rotate-key", auth, role("dean", "admin"), async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const secret = gate.newReaderSecret();
    const reader = await NfcReader.findByIdAndUpdate(req.params.id, { $set: gate.readerKeyFields(secret) }, { new: true }).lean();
    if (!reader) return notFound(res, "القارئ غير موجود");
    await audit(req.user.id, "reader.rotate", reader._id, {});
    return success(res, { reader: readerView(reader), key: gate.buildReaderKey(String(reader._id), secret) }, "تم توليد مفتاح جديد — المفتاح القديم لم يعد يعمل");
  } catch (err) { return serverError(res, err, "NFC reader rotate"); }
});

const kioskLimiter = rateLimit({
  windowMs: 60 * 1000, max: 120,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `nfck:${req.user?.id || req.ip}`,
  handler: (req, res) => res.status(429).json({ success: false, message: "عمليات مسح كثيرة، انتظر قليلاً" }),
  validate: { ip: false, default: false }
});

const isDeanLevel = (u) => (u?.roles || []).some(r => r === "dean" || r === "admin");
const isOperator = (reader, u) => (reader.operators || []).some(id => String(id) === String(u?.id));

router.get("/gate/operators", auth, role("dean", "admin"), async (req, res) => {
  try {
    const users = await User.find({ roles: "gate", deletedAt: null }).select("name email isActive").sort({ name: 1 }).lean();
    return success(res, users.map(u => ({ _id: String(u._id), name: u.name, email: u.email, active: u.isActive !== false })));
  } catch (err) { return serverError(res, err, "NFC gate operators"); }
});

// البوّاب يرى القارئات المُسندة إليه فقط، بلا مفاتيح ولا إحصاءات
router.get("/gate/my-readers", auth, role("gate", "dean", "admin"), async (req, res) => {
  try {
    const q = isDeanLevel(req.user) ? { active: true } : { active: true, operators: req.user.id };
    const readers = await NfcReader.find(q).sort({ createdAt: 1 }).lean();
    return success(res, readers.map(r => ({ _id: String(r._id), name: r.name, location: r.location || "", type: r.type, direction: r.direction })));
  } catch (err) { return serverError(res, err, "NFC my readers"); }
});

/* اسم الدفعة لبطاقة الطالب في وضع البوابة (ذاكرة صغيرة: الأسماء نادراً ما تتغير) */
const batchCache = new Map(); // id → { at, name }
async function batchNameOf(id) {
  if (!id || !isId(id)) return null;
  const key = String(id), hit = batchCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.name;
  let b = null;
  try { b = await Batch.findById(key).select("name").lean(); } catch { /* الاسم اختياري في العرض */ }
  if (batchCache.size > 500) batchCache.clear();
  batchCache.set(key, { at: Date.now(), name: b?.name || null });
  return b?.name || null;
}
const ROLE_ORDER = ["admin", "dean", "doctor", "leader", "gate", "student"];
const primaryRole = (roles = []) => ROLE_ORDER.find(r => roles.includes(r)) || "student";

// الهاتف كقارئ بوابة: نفس القرار والتسجيل، لكن بحساب العميد أو البوّاب المُسنَد بدلاً من مفتاح جهاز
router.post("/readers/:id/kiosk-check", auth, role("dean", "admin", "gate"), kioskLimiter, async (req, res) => {
  const started = Date.now();
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const reader = await NfcReader.findById(req.params.id).lean();
    if (!reader) return notFound(res, "القارئ غير موجود");
    const dean = isDeanLevel(req.user);
    // البوّاب غير المُسنَد لا يعرف حتى أن القارئ موجود
    if (!dean && !isOperator(reader, req.user)) return notFound(res, "القارئ غير موجود");
    const r = await decideWithSun(reader, req.body || {});
    const view = deviceView(r, started);
    const userId = r.user?._id || null;
    // تسجيل الحدث وجلب بيانات العرض معاً: البوّاب لا ينتظر عمليات متتالية
    const [ev, batchName, last] = await Promise.all([
      recordEvent(reader, r, { method: "kiosk", latencyMs: view.ms }),
      batchNameOf(r.user?.batch),
      gate.lastPass(userId, started)
    ]);
    touchReader(reader, req);
    return success(res, {
      ...view,
      eventId: ev?._id ? String(ev._id) : null,
      direction: r.direction,
      person: r.user ? {
        name: r.user.name,
        studentId: r.user.studentId || null,
        role: primaryRole(r.user.roles),
        batch: batchName,
        photo: photos.photoUrl(r.user)
      } : null,
      lastPass: last ? { direction: last.direction, at: last.at, sameReader: String(last.reader) === String(reader._id) } : null,
      uidSuffix: r.uid ? nfc.uidSuffix(r.uid) : null,
      // المعرّف الكامل لربط بطاقة جديدة يظهر للعميد فقط
      uid: dean && r.reason === "unknown_card" ? r.uid : null
    });
  } catch (err) { return serverError(res, err, "NFC kiosk check"); }
});

// البوّاب أو العميد: "الصورة لا تطابق" على حدث بوابة — يُعلَّم ويظهر في التنبيهات والمقاييس
router.post("/gate/events/:id/photo-mismatch", auth, role("dean", "admin", "gate"), async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, "معرّف غير صالح", 400);
    const ev = await NfcGateEvent.findById(req.params.id).select("reader user flags at").lean();
    if (!ev) return notFound(res, "الحدث غير موجود");
    if (!isDeanLevel(req.user)) {
      const reader = await NfcReader.findById(ev.reader).select("operators").lean();
      if (!reader || !isOperator(reader, req.user)) return notFound(res, "الحدث غير موجود");
      // البوّاب يبلّغ عن مرور حديث فقط، لا يعيد كتابة سجل قديم
      if (Date.now() - new Date(ev.at).getTime() > 15 * 60 * 1000) return fail(res, "انتهت مهلة الإبلاغ عن هذا المرور", 400);
    }
    await NfcGateEvent.updateOne({ _id: ev._id }, { $addToSet: { flags: { $each: ["photo_mismatch", "alert"] } } });
    try {
      await NfcAudit.create({ actor: req.user.id, action: "gate.photo_mismatch", entity: "gate_event", entityId: String(ev._id),
        meta: { user: ev.user ? String(ev.user) : null, reader: String(ev.reader), note: String(req.body?.note || "").slice(0, 200) } });
    } catch (e) { console.error("[NFC] audit failed:", e.message); }
    return success(res, { flagged: true }, "سُجّل عدم التطابق");
  } catch (err) { return serverError(res, err, "NFC gate photo mismatch"); }
});

async function eventViews(events) {
  const userIds = [...new Set(events.map(e => sid(e.user)).filter(isId))];
  const readerIds = [...new Set(events.map(e => sid(e.reader)).filter(isId))];
  const [users, readers] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select("name studentId").lean() : [],
    readerIds.length ? NfcReader.find({ _id: { $in: readerIds } }).select("name location").lean() : []
  ]);
  const um = new Map(users.map(u => [String(u._id), u]));
  const rm = new Map(readers.map(r => [String(r._id), r]));
  return events.map(e => {
    const u = um.get(sid(e.user));
    const r = rm.get(sid(e.reader));
    return {
      _id: String(e._id), at: e.at, clientAt: e.clientAt || null,
      decision: e.decision, reason: e.reason || null,
      message: e.decision === "allow" ? "سماح" : (gate.GATE_REASON_AR[e.reason] || "مرفوض"),
      direction: e.direction, method: e.method, flags: e.flags || [],
      latencyMs: e.latencyMs ?? null,
      person: u ? { _id: String(u._id), name: u.name, studentId: u.studentId || null } : null,
      reader: r ? { _id: String(r._id), name: r.name, location: r.location || "" } : null,
      uid: e.uid || null, uidSuffix: e.uidSuffix || null
    };
  });
}

router.get("/gate/events", auth, role("dean", "admin"), async (req, res) => {
  try {
    const q = {};
    if (req.query.reader) {
      if (!isId(req.query.reader)) return fail(res, "معرّف القارئ غير صالح", 400);
      q.reader = req.query.reader;
    }
    if (req.query.decision) {
      if (!["allow", "deny"].includes(req.query.decision)) return fail(res, "قيمة decision غير صالحة", 400);
      q.decision = req.query.decision;
    }
    if (req.query.user) {
      if (!isId(req.query.user)) return fail(res, "معرّف المستخدم غير صالح", 400);
      q.user = req.query.user;
    }
    if (req.query.since) {
      const d = new Date(req.query.since);
      if (Number.isNaN(d.getTime())) return fail(res, "قيمة since غير صالحة", 400);
      q.at = { $gt: d };
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit || "50", 10) || 50, 1), 200);
    const events = await NfcGateEvent.find(q).sort({ at: -1 }).limit(limit).lean();
    return success(res, await eventViews(events));
  } catch (err) { return serverError(res, err, "NFC gate events list"); }
});

router.get("/gate/summary", auth, role("dean", "admin"), async (req, res) => {
  try {
    const { since, today } = todayRange();
    const events = (await NfcGateEvent.find({ at: { $gte: since } }).sort({ at: 1 }).lean())
      .filter(e => nfc.collegeDate(new Date(e.clientAt || e.at)) === today);
    let allow = 0, deny = 0;
    const last = new Map(); // user → آخر عبور مسموح
    const alerts = [];
    for (const e of events) {
      if (e.decision === "allow") {
        allow += 1;
        if (e.user) last.set(sid(e.user), e.direction);
      } else {
        deny += 1;
        if ((e.flags || []).includes("alert")) alerts.push(e);
      }
    }
    const inside = [...last.values()].filter(d => d === "in").length;
    const readers = await NfcReader.find({}).select("lastSeenAt active").lean();
    return success(res, {
      date: today, allow, deny, inside,
      uniquePeople: last.size,
      readers: { total: readers.length, online: readers.filter(r => r.active && gate.isOnline(r)).length },
      alerts: await eventViews(alerts.slice(-10).reverse()),
      retentionDays: NfcGateEvent.retentionDays
    });
  } catch (err) { return serverError(res, err, "NFC gate summary"); }
});

/* حضر محاضرة بالبطاقة ولم يدخل من البوابة ذلك اليوم.
   أسباب بريئة كثيرة (مدخل آخر، دخل قبل تشغيل الجهاز) — لذلك قائمة مراجعة لا عقوبة.
   النمط المتكرر للطالب نفسه هو ما يستحق السؤال. */
router.get("/gate/no-entry", auth, role("dean", "admin"), async (req, res) => {
  try {
    const date = req.query.date ? String(req.query.date) : nfc.collegeDate();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, "التاريخ غير صالح (YYYY-MM-DD)", 400);
    const sessions = await NfcSession.find({ date }).select("subject date").lean();
    const empty = { date, operating: false, total: 0, students: [] };
    if (!sessions.length) return success(res, empty);
    const taps = await NfcTap.find({
      session: { $in: sessions.map(s => s._id) }, result: "accepted", direction: "in",
      method: { $ne: "manual" }, user: { $ne: null }
    }).select("session user method receivedAt").lean();
    if (!taps.length) return success(res, empty);
    const { operating, entered } = await gate.gateEntriesOn(date, taps.map(t => sid(t.user)));
    if (!operating) return success(res, empty);
    const missing = taps.filter(t => !entered.has(sid(t.user)));
    if (!missing.length) return success(res, { date, operating, total: 0, students: [] });

    const subjectIds = [...new Set(sessions.map(s => sid(s.subject)).filter(isId))];
    const userIds = [...new Set(missing.map(t => sid(t.user)))];
    const [users, subjects] = await Promise.all([
      User.find({ _id: { $in: userIds } }).select("name studentId").lean(),
      subjectIds.length ? Subject.find({ _id: { $in: subjectIds } }).select("name").lean() : []
    ]);
    const um = new Map(users.map(u => [String(u._id), u]));
    const subj = new Map(subjects.map(s => [String(s._id), s.name]));
    const sessSubj = new Map(sessions.map(s => [String(s._id), subj.get(sid(s.subject)) || ""]));
    const byUser = new Map();
    for (const t of missing.sort((a, b) => new Date(a.receivedAt) - new Date(b.receivedAt))) {
      const k = sid(t.user), u = um.get(k);
      if (!byUser.has(k)) byUser.set(k, { _id: k, name: u?.name || "—", studentId: u?.studentId || null, lectures: [] });
      byUser.get(k).lectures.push({ session: sid(t.session), subject: sessSubj.get(sid(t.session)) || "", at: t.receivedAt, method: t.method });
    }
    const students = [...byUser.values()].sort((a, b) => b.lectures.length - a.lectures.length || a.name.localeCompare(b.name, "ar"));
    return success(res, { date, operating, total: students.length, students });
  } catch (err) { return serverError(res, err, "NFC gate no-entry"); }
});

module.exports = router;
