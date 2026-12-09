/**
 * بطاقة NFC جامعية مربوطة بطالب — ميزة الحضور بالبطاقة (تجريبية، خلف NFC_ATTENDANCE_ENABLED).
 * البطاقة نفسها لا تحمل أي بيانات شخصية: معرّفها (UID) فقط، أو رمزاً موقّعاً.
 * الربط بالطالب وحالته وصلاحيته كلها هنا على الخادم.
 */
const mongoose = require("mongoose");

const NfcCardSchema = new mongoose.Schema(
  {
    uid: { type: String, required: true, trim: true, uppercase: true }, // hex كبير بلا فواصل
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    studentNumber: { type: String, trim: true, uppercase: true, default: null },
    entryYear: { type: Number, default: null },
    expiresAt: { type: Date, default: null },
    status: { type: String, enum: ["active", "suspended", "lost", "expired"], default: "active" },
    cardType: { type: String, enum: ["classic", "ntag", "ntag424", "other"], default: "classic" },
    keyId: { type: String, default: null },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    statusReason: { type: String, default: null, maxlength: 200 },
    replacedBy: { type: mongoose.Schema.Types.ObjectId, ref: "NfcCard", default: null },
    // NTAG 424 SUN: آخر عدّاد قراءة رأيناه — الرابط المنسوخ لا يتقدم عدّاده فيُكشف
    sdmCounter: { type: Number, default: -1 },
    sdmSeenAt: { type: Date, default: null }
  },
  { timestamps: true, collection: "nfc_cards" }
);

NfcCardSchema.index({ uid: 1 }, { unique: true });
// بطاقة نشطة واحدة لكل طالب
NfcCardSchema.index({ user: 1 }, { unique: true, partialFilterExpression: { status: "active" } });

module.exports = mongoose.model("NfcCard", NfcCardSchema);
