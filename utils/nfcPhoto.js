/**
 * صور الهوية للبوابة والحضور.
 *
 * - يرفعها العميد/المسؤول فقط، لا الطالب: صورة يختارها الطالب لنفسه لا تحمي من إعارة البطاقة.
 * - تُحفظ في uploads/photos (مجلد خاص لا يُخدَم للعموم — انظر PRIVATE_UPLOAD_DIRS في server.js).
 * - تُعرض عبر رابط موقّع قصير العمر: يعمل في <img> وفي قارئ ESP32 بلا ترويسات مصادقة،
 *   ولا يصلح الرابط المسرّب بعد دقائق.
 * - نسختان: عرض الهاتف (360×450) وشاشة القارئ (120×150، JPEG أساسي يفكّه ESP32).
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SIZES = { m: { w: 360, h: 450, q: 82 }, s: { w: 120, h: 150, q: 72 } };
const URL_TTL_SEC = 10 * 60;
const MAX_BYTES = 6 * 1024 * 1024;

function photoDir() {
  return process.env.NFC_PHOTO_DIR || path.join(__dirname, "..", "uploads", "photos");
}
const fileOf = (userId, size) => path.join(photoDir(), `${String(userId)}${size === "s" ? ".s" : ""}.jpg`);

function signingKey() {
  // مفتاح مستقل اختياري، وإلا مشتق من JWT_SECRET (لا يُطبع ولا يُخزَّن)
  const base = process.env.NFC_PHOTO_KEY || process.env.JWT_SECRET || "";
  return crypto.createHash("sha256").update("nfc-photo:" + base).digest();
}
const sign = (id, size, exp) => crypto.createHmac("sha256", signingKey()).update(`${id}|${size}|${exp}`).digest("base64url").slice(0, 32);

/** رابط موقّع للصورة، أو null إن لم تكن للمستخدم صورة */
function photoUrl(user, size = "m", now = Date.now()) {
  if (!user?._id || !user.photoAt) return null;
  const id = String(user._id);
  const s = size === "s" ? "s" : "m";
  // نقرّب الانتهاء لدقيقة كاملة حتى يتطابق الرابط بين الطلبات فيعمل كاش المتصفح
  const exp = Math.ceil((now / 1000 + URL_TTL_SEC) / 60) * 60;
  const v = new Date(user.photoAt).getTime().toString(36);
  return `/api/nfc/photo/${id}?s=${s}&v=${v}&e=${exp}&sig=${sign(id, s, exp)}`;
}

function verifyUrl(id, { s, e, sig } = {}, now = Date.now()) {
  const size = s === "s" ? "s" : "m";
  const exp = parseInt(e, 10);
  if (!/^[a-f0-9]{24}$/i.test(String(id)) || !exp || exp * 1000 < now || typeof sig !== "string") return null;
  const want = Buffer.from(sign(String(id), size, exp));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return { file: fileOf(id, size), maxAge: Math.max(0, exp - Math.floor(now / 1000)) };
}

/** يقص الصورة على الوجه (وسط الإطار) ويحفظ النسختين. يرمي خطأً بـ status 400 إن لم تكن صورة صالحة */
async function savePhoto(userId, buffer) {
  if (!buffer || !buffer.length || buffer.length > MAX_BYTES) throw Object.assign(new Error("حجم الصورة غير مقبول (حتى 6MB)"), { status: 400 });
  const { Jimp } = require("jimp");
  let img;
  try { img = await Jimp.read(buffer); } catch { throw Object.assign(new Error("الملف ليس صورة JPG أو PNG صالحة"), { status: 400 }); }
  if (img.width < 80 || img.height < 80) throw Object.assign(new Error("الصورة صغيرة جداً"), { status: 400 });
  fs.mkdirSync(photoDir(), { recursive: true });
  for (const [key, z] of Object.entries(SIZES)) {
    const out = img.clone().cover({ w: z.w, h: z.h });
    const buf = await out.getBuffer("image/jpeg", { quality: z.q });
    fs.writeFileSync(fileOf(userId, key), buf);
  }
}

/* ───────────── المسار السريع: نسختان جاهزتان من المتصفح ─────────────
   ترميز JPEG بـ jimp بطيء (ثوانٍ لكل صورة على خادم مشترك)، فالمتصفح يقص ويصغّر
   النسختين بنفسه، ونحن نتحقق من الترويسة فقط: JPEG حقيقي بالمقاس المضبوط
   (والصغيرة baseline لأن مفكّك ESP32 لا يقرأ progressive). أي شك ← المسار البطيء. */
function jpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), baseline: m === 0xc0 || m === 0xc1 };
    }
    if (m === 0xda) return null; // بدأت البيانات قبل ترويسة الأبعاد
    i += 2 + len;
  }
  return null;
}
const PREPARED_MAX = { m: 400 * 1024, s: 60 * 1024 };
function preparedOk(buf, key) {
  const z = SIZES[key], info = jpegInfo(buf);
  return Boolean(info && info.w === z.w && info.h === z.h && buf.length <= PREPARED_MAX[key] && (key !== "s" || info.baseline));
}
/** يحفظ النسختين كما هما إن كانتا سليمتين، وإلا يعالج الكبيرة بـ jimp. يعيد "fast" أو "slow" */
async function savePrepared(userId, mBuf, sBuf) {
  if (preparedOk(mBuf, "m") && preparedOk(sBuf, "s")) {
    fs.mkdirSync(photoDir(), { recursive: true });
    fs.writeFileSync(fileOf(userId, "m"), mBuf);
    fs.writeFileSync(fileOf(userId, "s"), sBuf);
    return "fast";
  }
  await savePhoto(userId, mBuf);
  return "slow";
}

function removePhoto(userId) {
  for (const key of Object.keys(SIZES)) {
    try { fs.unlinkSync(fileOf(userId, key)); } catch { /* غير موجودة */ }
  }
}

module.exports = { photoUrl, verifyUrl, savePhoto, savePrepared, jpegInfo, removePhoto, MAX_BYTES, URL_TTL_SEC, SIZES };
