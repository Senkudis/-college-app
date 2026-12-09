/**
 * ربط التحقق من NTAG 424 SUN بسجلات البطاقات: منع إعادة استخدام الرابط (العدّاد يتقدم دائماً).
 *
 * strict (المحاضرة والبوابة المباشرة): العدّاد يجب أن يكون أكبر من آخر عدّاد رأيناه.
 * offline (المزامنة اللاحقة): اللمسات المؤجلة قد تصل بعد لمسات أحدث، فالعدّاد الأصغر
 *          يُقبل بعلامة sun_out_of_order ما دام التوقيع سليماً — لا يُرفض طالب حقيقي.
 * view (صفحة التحقق العامة): إعادة فتح الرابط نفسه خلال دقيقتين تُعرض "أصلية" (تحديث الصفحة).
 */
const NfcCard = require("../models/NfcCard");
const ntag = require("./ntag424");

const VIEW_GRACE_MS = 2 * 60 * 1000;

/**
 * @returns {Promise<{ ok: boolean, reason?: string, uid?: string, counter?: number, mode?: string,
 *           card?: object|null, flags: string[], repeat?: boolean }>}
 */
async function check(sunInput, { mode = "strict", now = Date.now() } = {}) {
  const flags = [];
  const parsed = ntag.parseSun(sunInput);
  if (!parsed) return { ok: false, reason: "invalid_sun", flags };
  const v = ntag.verifySun(parsed);
  if (!v.ok) return { ok: false, reason: v.reason === "sun_disabled" ? "sun_disabled" : "invalid_sun", flags };
  if (v.mode !== "diversified") flags.push("sun_" + v.mode);

  const card = await NfcCard.findOne({ uid: v.uid }).lean();
  // بطاقة أصلية غير مربوطة بطالب: نُعيد المعرّف ليقرر المستدعي (بطاقة غير مسجلة)
  if (!card) return { ok: true, uid: v.uid, counter: v.counter, mode: v.mode, card: null, flags };

  const last = Number.isInteger(card.sdmCounter) ? card.sdmCounter : -1;
  if (v.counter <= last) {
    const seenAt = card.sdmSeenAt ? new Date(card.sdmSeenAt).getTime() : 0;
    if (mode === "view" && v.counter === last && now - seenAt < VIEW_GRACE_MS) {
      return { ok: true, uid: v.uid, counter: v.counter, mode: v.mode, card, flags, repeat: true };
    }
    if (mode === "offline" && v.counter < last) {
      flags.push("sun_out_of_order");
      return { ok: true, uid: v.uid, counter: v.counter, mode: v.mode, card, flags };
    }
    return { ok: false, reason: "sun_replay", uid: v.uid, counter: v.counter, card, flags };
  }
  // التقدم ذرّي: إن سبقنا طلب آخر بالعدّاد نفسه فهذه نسخة
  const r = await NfcCard.updateOne(
    { _id: card._id, sdmCounter: { $lt: v.counter } },
    { $set: { sdmCounter: v.counter, sdmSeenAt: new Date(now), cardType: "ntag424" } }
  );
  const changed = r?.modifiedCount ?? r?.nModified ?? 0;
  if (!changed && !(card.sdmCounter === undefined || card.sdmCounter === null)) {
    return { ok: false, reason: "sun_replay", uid: v.uid, counter: v.counter, card, flags };
  }
  if (!changed) {
    // سجل قديم بلا حقل العدّاد: أول ظهور
    await NfcCard.updateOne({ _id: card._id }, { $set: { sdmCounter: v.counter, sdmSeenAt: new Date(now), cardType: "ntag424" } });
  }
  return { ok: true, uid: v.uid, counter: v.counter, mode: v.mode, card, flags };
}

module.exports = { check, VIEW_GRACE_MS };
