/**
 * utils/nfcGate.js — منطق البوابة (المرحلة الثانية، تجريبية).
 *
 * - مفتاح القارئ: "NR1.<readerId>.<سر 43 حرفاً base64url>" يُعرض مرة واحدة.
 *   نخزّن SHA-256 للسر فقط (السر عشوائي 256 بت، فلا حاجة لـ bcrypt البطيء
 *   في مسار يجب أن يرد في أقل من 300 ملّي ثانية).
 * - قرار البوابة: نفس قواعد البطاقة في الحضور (مسجلة، غير موقوفة، غير مفقودة،
 *   غير منتهية، حساب نشط) + الأدوار المسموحة للقارئ + ساعات العمل.
 * - ذاكرة مؤقتة للبطاقات (15 ثانية) لتسريع الرد. تُمسح فوراً عند أي تغيير
 *   على البطاقات من لوحة الإدارة (clearCardCache)، وإلا تنتهي وحدها.
 * - قائمة السماح للقارئ دون اتصال: HMAC-SHA256(salt القارئ، UID) أول 16 خانة.
 */
const crypto = require("crypto");
const nfc = require("./nfc");
const NfcCard = require("../models/NfcCard");
const User = require("../models/User");
const NfcGateEvent = require("../models/NfcGateEvent");

const KEY_PREFIX = "NR1";
const CACHE_TTL_MS = 15 * 1000;
const CACHE_MAX = 5000;
const ONLINE_WINDOW_MS = 2 * 60 * 1000;

const GATE_REASON_AR = {
  reader_disabled: "القارئ معطّل",
  bad_uid: "تعذّرت قراءة البطاقة",
  invalid_signature: "بطاقة غير موثوقة",
  unknown_card: "بطاقة غير مسجلة",
  suspended: "البطاقة موقوفة",
  lost: "بطاقة مُبلَّغ عن فقدها",
  expired: "البطاقة منتهية",
  inactive_account: "الحساب غير نشط",
  role_not_allowed: "غير مصرّح له بهذا المدخل",
  outside_hours: "خارج ساعات الدخول",
  invalid_sun: "بطاقة غير أصلية",
  sun_replay: "نسخة من البطاقة — ليست الأصلية",
  sun_disabled: "التحقق من البطاقة غير مُعدّ",
  sun_required: "بطاقة 424 بلا رابط تحقق — نسخة، أو قارئ يحتاج تحديثاً"
};
// رفض يستحق تنبيه العميد فوراً
const ALERT_REASONS = new Set(["lost", "suspended", "invalid_signature", "invalid_sun", "sun_replay", "sun_required"]);

/* ───────────── مفاتيح القارئات ───────────── */
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function newReaderSecret() {
  return crypto.randomBytes(32).toString("base64url");
}
function buildReaderKey(readerId, secret) {
  return `${KEY_PREFIX}.${readerId}.${secret}`;
}
function readerKeyFields(secret) {
  return { keyHash: sha256(secret), keyPrefix: secret.slice(0, 6) };
}
function parseReaderKey(raw) {
  const parts = String(raw || "").trim().split(".");
  if (parts.length !== 3 || parts[0] !== KEY_PREFIX) return null;
  if (!/^[a-f0-9]{24}$/i.test(parts[1]) || !/^[A-Za-z0-9_-]{32,64}$/.test(parts[2])) return null;
  return { readerId: parts[1], secret: parts[2] };
}
function secretMatches(secret, keyHash) {
  const a = Buffer.from(sha256(secret), "hex");
  const b = Buffer.from(String(keyHash || ""), "hex");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}
function newSalt() { return crypto.randomBytes(16).toString("hex"); }

/* ───────────── ساعات العمل بتوقيت الكلية ───────────── */
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function localClock(d = new Date()) {
  const tz = process.env.CRON_TZ || "Africa/Khartoum";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23"
    }).formatToParts(d);
    const get = (t) => parts.find(p => p.type === t)?.value;
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
    return { hhmm: `${get("hour")}:${get("minute")}`, day };
  } catch {
    return { hhmm: d.toISOString().slice(11, 16), day: d.getUTCDay() };
  }
}
function validHours(h) {
  if (!h) return true;
  const { from, to, days } = h;
  if ((from && !HHMM.test(from)) || (to && !HHMM.test(to))) return false;
  if (Boolean(from) !== Boolean(to)) return false;
  if (days && (!Array.isArray(days) || days.some(x => !Number.isInteger(x) || x < 0 || x > 6))) return false;
  return true;
}
function withinHours(hours, d = new Date()) {
  if (!hours) return true;
  const { hhmm, day } = localClock(d);
  if (Array.isArray(hours.days) && hours.days.length && !hours.days.includes(day)) return false;
  if (!hours.from || !hours.to) return true;
  // نافذة تعبر منتصف الليل (22:00 → 06:00) مدعومة
  return hours.from <= hours.to
    ? hhmm >= hours.from && hhmm < hours.to
    : hhmm >= hours.from || hhmm < hours.to;
}

/* ───────────── ذاكرة البطاقات المؤقتة ───────────── */
const cardCache = new Map(); // uid → { at, card, user }
function clearCardCache() { cardCache.clear(); }

async function lookupCard(uid, now = Date.now()) {
  const hit = cardCache.get(uid);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit;
  const card = await NfcCard.findOne({ uid }).select("uid user status expiresAt cardType").lean();
  const user = card
    ? await User.findById(card.user).select("name roles isActive isPendingRegistration studentId batch photoAt").lean()
    : null;
  const entry = { at: now, card, user };
  if (cardCache.size >= CACHE_MAX) cardCache.delete(cardCache.keys().next().value);
  cardCache.set(uid, entry);
  return entry;
}

/* ───────────── القرار ───────────── */
/**
 * @returns {{ decision: "allow"|"deny", reason: string|null, uid: string|null,
 *            card: object|null, user: object|null, direction: "in"|"out", alert: boolean }}
 */
/* sunVerified: المعرّف جاء من رابط NTAG 424 موقّع تحقق منه المستدعي (nfcSun.check).
   بطاقة مسجلة كـ 424 لا تُقبل بمعرّفها وحده: نسخ المعرّف على بطاقة أخرى سهل،
   والرابط الموقّع هو ما لا يُنسخ. */
async function decide({ reader, uid: rawUid, token, direction, at = new Date(), now = Date.now(), sunVerified = false }) {
  const dir = reader.direction === "in" || reader.direction === "out"
    ? reader.direction
    : (direction === "out" ? "out" : "in");
  const out = (decision, reason, extra = {}) => ({
    decision, reason, direction: dir, uid: null, card: null, user: null,
    alert: ALERT_REASONS.has(reason), ...extra
  });

  if (!reader.active) return out("deny", "reader_disabled");

  let uid;
  if (token) {
    const v = nfc.verifyCardToken(token);
    if (!v) return out("deny", "invalid_signature");
    uid = v.uid;
  } else {
    uid = nfc.normalizeUid(rawUid);
    if (!uid) return out("deny", "bad_uid");
  }

  const { card, user } = await lookupCard(uid, now);
  if (!card) return out("deny", "unknown_card", { uid });
  const base = { uid, card, user };
  if (card.cardType === "ntag424" && !sunVerified) return out("deny", "sun_required", base);
  if (card.status === "lost") return out("deny", "lost", base);
  if (card.status === "suspended") return out("deny", "suspended", base);
  if (card.status === "expired" || (card.expiresAt && new Date(card.expiresAt).getTime() < at.getTime())) {
    return out("deny", "expired", base);
  }
  if (!user || user.isActive === false || user.isPendingRegistration === true) return out("deny", "inactive_account", base);
  const allowed = reader.allowedRoles?.length ? reader.allowedRoles : ["student", "leader"];
  if (!(user.roles || []).some(r => allowed.includes(r))) return out("deny", "role_not_allowed", base);
  if (!withinHours(reader.hours, at)) return out("deny", "outside_hours", base);
  return out("allow", null, base);
}

/* ───────────── قائمة السماح دون اتصال ───────────── */
function allowlistHash(salt, uid) {
  return crypto.createHmac("sha256", salt).update(uid).digest("hex").slice(0, 16);
}

async function buildAllowlist(reader, now = new Date()) {
  const allowed = reader.allowedRoles?.length ? reader.allowedRoles : ["student", "leader"];
  const cards = await NfcCard.find({ status: "active" }).select("uid user expiresAt").lean();
  const live = cards.filter(c => !c.expiresAt || new Date(c.expiresAt).getTime() > now.getTime());
  const users = live.length
    ? await User.find({ _id: { $in: live.map(c => c.user) } }).select("roles isActive isPendingRegistration").lean()
    : [];
  const ok = new Set(users
    .filter(u => u.isActive !== false && u.isPendingRegistration !== true && (u.roles || []).some(r => allowed.includes(r)))
    .map(u => String(u._id)));
  const entries = live.filter(c => ok.has(String(c.user))).map(c => allowlistHash(reader.salt, c.uid)).sort();
  const hours = reader.hours && (reader.hours.from || reader.hours.days?.length)
    ? { from: reader.hours.from || null, to: reader.hours.to || null, days: reader.hours.days || [] }
    : null;
  const etag = sha256(JSON.stringify([entries, hours, reader.active, reader.direction])).slice(0, 16);
  return { etag, salt: reader.salt, active: reader.active, direction: reader.direction, hours, tz: process.env.CRON_TZ || "Africa/Khartoum", entries };
}

function isOnline(reader, now = Date.now()) {
  return Boolean(reader.lastSeenAt) && now - new Date(reader.lastSeenAt).getTime() < ONLINE_WINDOW_MS;
}

/* ───────────── حدود يوم الكلية (لتقارير اليوم) ───────────── */
function collegeDayBounds(dateStr) {
  const [y, m, d] = String(dateStr || "").split("-").map(Number);
  if (!y || !m || !d) return null;
  const guess = Date.UTC(y, m - 1, d);
  let offset = 0;
  try {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone: process.env.CRON_TZ || "Africa/Khartoum", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(guess));
    const g = (t) => Number(p.find(x => x.type === t).value);
    offset = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - guess;
  } catch { /* UTC */ }
  const start = new Date(guess - offset);
  return { start, end: new Date(start.getTime() + 24 * 3600 * 1000) };
}

// آخر عبور مسموح للشخص قبل لحظة معينة (find+limit لا findOne: الترتيب مضمون في كل الحالات)
async function lastPass(userId, beforeMs = Date.now()) {
  if (!userId) return null;
  const list = await NfcGateEvent.find({ user: userId, decision: "allow", at: { $lt: new Date(beforeMs) } })
    .sort({ at: -1 }).limit(1).select("direction at reader").lean();
  return list[0] || null;
}


/* ───────────── دخول البوابة في يوم معين (لربطه بحضور المحاضرات) ─────────────
   operating = هل عملت البوابة ذلك اليوم أصلاً؟ إن لم تعمل لا نُعلِّم أحداً،
   وإلا صار كل الحاضرين «بلا دخول» يوم تعطّل الجهاز. */
const entriesCache = new Map(); // key → { at, v }
async function gateEntriesOn(dateStr, userIds, now = Date.now()) {
  const ids = [...new Set((userIds || []).map(String))].sort();
  const empty = { operating: false, entered: new Set() };
  const b = collegeDayBounds(dateStr);
  if (!b || !ids.length) return empty;
  const key = dateStr + "|" + ids.join(",");
  const hit = entriesCache.get(key);
  if (hit && now - hit.at < 15 * 1000) return hit.v;
  const range = { $gte: b.start, $lt: b.end };
  const operating = (await NfcGateEvent.countDocuments({ at: range })) > 0;
  let entered = new Set();
  if (operating) {
    const ev = await NfcGateEvent.find({ user: { $in: ids }, decision: "allow", direction: "in", at: range }).select("user").lean();
    entered = new Set(ev.map(e => String(e.user)));
  }
  const v = { operating, entered };
  if (entriesCache.size > 300) entriesCache.clear();
  entriesCache.set(key, { at: now, v });
  return v;
}
function clearEntriesCache() { entriesCache.clear(); }

module.exports = {
  GATE_REASON_AR, ALERT_REASONS,
  newReaderSecret, buildReaderKey, readerKeyFields, parseReaderKey, secretMatches, newSalt,
  validHours, withinHours, localClock,
  clearCardCache, lookupCard, decide,
  allowlistHash, buildAllowlist, isOnline,
  collegeDayBounds, lastPass, gateEntriesOn, clearEntriesCache
};
