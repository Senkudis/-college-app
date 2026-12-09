/**
 * حذف الحساب: طلب يراجعه العميد/المسؤول، ومهلة تنفيذ تلقائي.
 *
 * لماذا ليس حذفاً فورياً؟ زر الحذف الفوري كان يتيح لأي طالب محو حسابه بلمسة
 * (بالخطأ أو تهرّباً من التزام)، والإدارة لا تعلم.
 * لماذا ليس موافقة إلزامية فقط؟ آبل (بند 5.1.1v) ترفض التطبيق إن كان الحذف
 * معلّقاً على جهة قد لا تستجيب أبداً. الحل الوسط:
 *   - الطالب يبدأ الطلب من التطبيق ويبقى حسابه يعمل، ويستطيع إلغاءه.
 *   - العميد/المسؤول يوافق (حذف فوري) أو يرفض بسبب يصل للطالب.
 *   - إن لم يُتخذ قرار خلال GRACE_DAYS يُنفَّذ الحذف تلقائياً.
 */
const crypto = require("crypto");
const User = require("../models/User");

const GRACE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const dueAt = (requestedAt) => new Date(new Date(requestedAt).getTime() + GRACE_DAYS * DAY_MS);

/** يمسح البيانات الشخصية ويعلّم الحساب محذوفاً (السجلات الأكاديمية والمالية تبقى بمعرّف مجهول) */
async function anonymize(user) {
  const anonId = String(user._id).slice(-6);
  user.name = `حساب محذوف ${anonId}`;
  // بريد فريد لا يشير إلى شخص، ويُبقي فهرس التفرّد سليماً
  user.email = `deleted-${user._id}@deleted.invalid`;
  user.phone = "";
  user.password = crypto.randomBytes(32).toString("hex");
  user.fcmTokens = [];
  user.webPushSubscriptions = [];
  user.passkeys = [];
  user.currentSessionId = null;
  user.currentChallenge = null;
  user.resetPasswordCode = null;
  user.resetPasswordExpires = null;
  user.blockedUsers = [];
  user.isActive = false;
  user.deletionRequest = { requestedAt: null, reason: "" };
  user.deletedAt = new Date();
  await user.save();
  // صورة الهوية بيانات شخصية أيضاً
  if (user.photoAt) {
    try { require("./nfcPhoto").removePhoto(user._id); } catch { /* لا شيء */ }
  }
  return user;
}

/** حالة طلب الحذف كما يراها صاحب الحساب */
function statusOf(user) {
  const r = user?.deletionRequest || {};
  return {
    pending: Boolean(r.requestedAt),
    requestedAt: r.requestedAt || null,
    dueAt: r.requestedAt ? dueAt(r.requestedAt) : null,
    graceDays: GRACE_DAYS,
    lastRejection: r.rejectedAt ? { at: r.rejectedAt, reason: r.rejectReason || "" } : null
  };
}

/** ينفّذ الطلبات التي انقضت مهلتها دون قرار. يعيد عدد الحسابات المحذوفة */
async function sweepExpired(now = Date.now()) {
  const cutoff = new Date(now - GRACE_DAYS * DAY_MS);
  const due = await User.find({ "deletionRequest.requestedAt": { $ne: null, $lte: cutoff } });
  let n = 0;
  for (const u of due) {
    // تحقق ثانٍ في الذاكرة: لا نعتمد على مقارنة التاريخ في الاستعلام وحده
    if (!u.deletionRequest?.requestedAt || new Date(u.deletionRequest.requestedAt).getTime() > cutoff.getTime()) continue;
    await anonymize(u);
    n++;
  }
  return n;
}

module.exports = { GRACE_DAYS, dueAt, anonymize, statusOf, sweepExpired };
