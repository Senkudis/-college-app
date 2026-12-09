/**
 * utils/nfc.js — أدوات ميزة الحضور بالبطاقة (تجريبية).
 *
 * - مفتاح التشغيل: NFC_ATTENDANCE_ENABLED في البيئة له الكلمة الأخيرة
 *   (true/false). إن لم يُضبط نقرأ الإعداد nfcAttendanceEnabled من Setting.
 *   الافتراضي: مطفأ.
 * - توحيد معرّف البطاقة (UID): hex بأحرف كبيرة بلا فواصل.
 * - رمز البطاقة الموقّع (لبطاقات NTAG التي يُكتب عليها سجل NDEF):
 *     NC1.<keyId>.<UID>.<توقيع>
 *   مفاتيح التوقيع في NFC_SIGNING_KEYS بصيغة "k2:سر,k1:سر" — الأول هو الحالي
 *   والبقية تُقبل للتحقق فقط، فيمكن تدوير المفتاح دون إبطال البطاقات المكتوبة.
 * - رمز الجلسة الدوّار (QR) ورمزها الرقمي (6 أرقام) يتغيران كل 15 ثانية.
 *
 * ملاحظة صريحة: التوقيع الثابت يمنع اختراع بطاقة لطالب، لكنه لا يمنع نسخ
 * بطاقة موجودة. مقاومة النسخ الحقيقية تحتاج بطاقات NTAG 424 DNA (مرحلة لاحقة).
 */
const crypto = require("crypto");
const Setting = require("../models/Setting");

/* ───────────── مفتاح التشغيل ───────────── */
let flagCache = { value: false, at: 0 };
const FLAG_TTL_MS = 30 * 1000;

async function isNfcEnabled() {
  const env = String(process.env.NFC_ATTENDANCE_ENABLED || "").trim().toLowerCase();
  if (env === "true" || env === "1") return true;
  if (env === "false" || env === "0") return false;
  if (Date.now() - flagCache.at < FLAG_TTL_MS) return flagCache.value;
  let value = false;
  try {
    const s = await Setting.findOne({ key: "nfcAttendanceEnabled" }).lean();
    value = s?.value === true || s?.value === "true";
  } catch { value = false; }
  flagCache = { value, at: Date.now() };
  return value;
}
function resetFlagCache() { flagCache = { value: false, at: 0 }; }

/* ───────────── معرّف البطاقة ───────────── */
/** "04:a1:b2:c3" أو "04 A1 B2 C3" → "04A1B2C3". يقبل 4 أو 7 أو 10 بايت (ISO 14443). */
function normalizeUid(raw) {
  const hex = String(raw ?? "").replace(/[\s:\-]/g, "").toUpperCase();
  if (!/^[0-9A-F]+$/.test(hex)) return null;
  if (![8, 14, 20].includes(hex.length)) return null;
  return hex;
}
function uidSuffix(uid) { return uid ? String(uid).slice(-4) : null; }

/* ───────────── المفاتيح ───────────── */
function signingKeys() {
  const raw = String(process.env.NFC_SIGNING_KEYS || "").trim();
  const keys = [];
  if (raw) {
    for (const part of raw.split(",")) {
      const idx = part.indexOf(":");
      if (idx <= 0) continue;
      const id = part.slice(0, idx).trim();
      const secret = part.slice(idx + 1).trim();
      if (/^[A-Za-z0-9]{1,8}$/.test(id) && secret.length >= 16) keys.push({ id, secret });
    }
  }
  if (!keys.length) {
    // احتياطي للتجربة: مفتاح مشتق من JWT_SECRET. للإنتاج اضبط NFC_SIGNING_KEYS.
    const base = process.env.JWT_SECRET || "dev-only-nfc-secret";
    keys.push({ id: "k0", secret: crypto.createHmac("sha256", base).update("nfc-signing-v1").digest("hex") });
  }
  return keys;
}
function hmac(secret, data) {
  return crypto.createHmac("sha256", secret).update(data).digest();
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* ───────────── رمز البطاقة الموقّع ───────────── */
const CARD_SIG_LEN = 22; // ~132 بت
function signCardToken(uid, keyId) {
  const norm = normalizeUid(uid);
  if (!norm) throw new Error("invalid uid");
  const keys = signingKeys();
  const key = keyId ? keys.find(k => k.id === keyId) : keys[0];
  if (!key) throw new Error("unknown key");
  const sig = hmac(key.secret, `nfc-card:v1:${norm}`).toString("base64url").slice(0, CARD_SIG_LEN);
  return `NC1.${key.id}.${norm}.${sig}`;
}
/** يعيد { uid, keyId } إن كان التوقيع سليماً، وإلا null. */
function verifyCardToken(token) {
  const m = /^NC1\.([A-Za-z0-9]{1,8})\.([0-9A-F]{8,20})\.([A-Za-z0-9_-]{22})$/.exec(String(token || "").trim());
  if (!m) return null;
  const [, keyId, uid, sig] = m;
  if (!normalizeUid(uid)) return null;
  const key = signingKeys().find(k => k.id === keyId);
  if (!key) return null;
  const expected = hmac(key.secret, `nfc-card:v1:${uid}`).toString("base64url").slice(0, CARD_SIG_LEN);
  return safeEqual(expected, sig) ? { uid, keyId } : null;
}

/* ───────────── رمز الجلسة الدوّار ───────────── */
const SLOT_MS = 15 * 1000;
function currentSlot(now = Date.now()) { return Math.floor(now / SLOT_MS); }
function sessionSig(sessionId, slot) {
  return hmac(signingKeys()[0].secret, `nfc-session:v1:${String(sessionId).toLowerCase()}:${slot}`);
}
function sessionCode(sessionId, slot = currentSlot()) {
  return `NS1.${String(sessionId).toLowerCase()}.${slot}.${sessionSig(sessionId, slot).toString("base64url").slice(0, 16)}`;
}
function sessionPin(sessionId, slot = currentSlot()) {
  const n = sessionSig(sessionId, slot).readUInt32BE(28) % 1000000;
  return String(n).padStart(6, "0");
}
/** القبول للنافذة الحالية والسابقة (حتى 30 ثانية) لتعويض بطء المسح. */
function acceptableSlots(now = Date.now()) { const s = currentSlot(now); return [s, s - 1]; }
/** يعيد معرّف الجلسة إن كان الرمز سليماً وحديثاً، وإلا null. */
function verifySessionCode(code, now = Date.now()) {
  const m = /^NS1\.([a-f0-9]{24})\.(\d{1,12})\.([A-Za-z0-9_-]{16})$/.exec(String(code || "").trim());
  if (!m) return null;
  const [, sessionId, slotStr, sig] = m;
  const slot = Number(slotStr);
  if (!acceptableSlots(now).includes(slot)) return null;
  const expected = sessionSig(sessionId, slot).toString("base64url").slice(0, 16);
  return safeEqual(expected, sig) ? sessionId : null;
}
function pinMatches(sessionId, pin, now = Date.now()) {
  const p = String(pin || "").trim();
  if (!/^\d{6}$/.test(p)) return false;
  return acceptableSlots(now).some(slot => safeEqual(sessionPin(sessionId, slot), p));
}

/* ───────────── تاريخ الكلية ───────────── */
function collegeDate(d = new Date()) {
  const tz = process.env.CRON_TZ || "Africa/Khartoum";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

module.exports = {
  isNfcEnabled, resetFlagCache,
  normalizeUid, uidSuffix,
  signCardToken, verifyCardToken,
  SLOT_MS, currentSlot, sessionCode, sessionPin, verifySessionCode, pinMatches,
  collegeDate
};
