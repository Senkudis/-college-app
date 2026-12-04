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

function removePhoto(userId) {
  for (const key of Object.keys(SIZES)) {
    try { fs.unlinkSync(fileOf(userId, key)); } catch { /* غير موجودة */ }
  }
}

module.exports = { photoUrl, verifyUrl, savePhoto, removePhoto, MAX_BYTES, URL_TTL_SEC };
