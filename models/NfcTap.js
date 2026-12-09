/**
 * كل محاولة تسجيل (مسح بطاقة، QR، أو مزامنة دون اتصال) — المقبولة والمرفوضة.
 * المرفوضة تبقى للمراجعة ومكافحة الغش. الحضور يُشتق من المقبولة فقط.
 */
const mongoose = require("mongoose");

const NfcTapSchema = new mongoose.Schema(
  {
    session: { type: mongoose.Schema.Types.ObjectId, ref: "NfcSession", required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // الطالب (إن عُرف)
    card: { type: mongoose.Schema.Types.ObjectId, ref: "NfcCard", default: null },
    uidSuffix: { type: String, default: null }, // آخر 4 خانات فقط لبطاقة مجهولة — لا نخزّن المعرّف كاملاً
    method: { type: String, enum: ["nfc", "qr", "manual", "offline_sync"], required: true },
    direction: { type: String, enum: ["in", "out"], default: "in" },
    clientTappedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: Date.now },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // الجهاز/الشخص الذي سجّل
    clientEventId: { type: String, default: null, maxlength: 80 },
    result: { type: String, enum: ["accepted", "rejected", "duplicate"], required: true },
    reason: { type: String, default: null },
    flags: [{ type: String }],
    latencyMs: { type: Number, default: null } // زمن قرار الخادم (للمقاييس)
  },
  { timestamps: false, collection: "nfc_taps" }
);

NfcTapSchema.index({ clientEventId: 1 }, { unique: true, partialFilterExpression: { clientEventId: { $type: "string" } } });
// تسجيل مقبول واحد لكل طالب واتجاه في الجلسة — الحماية الأخيرة من السباق بين طلبين متزامنين
NfcTapSchema.index({ session: 1, user: 1, direction: 1 }, { unique: true, partialFilterExpression: { result: "accepted" } });
NfcTapSchema.index({ session: 1, receivedAt: -1 });

module.exports = mongoose.model("NfcTap", NfcTapSchema);
