/**
 * حدث بوابة: مسح بطاقة على قارئ ثابت وقرار السماح أو الرفض.
 *
 * - المعرّف الكامل للبطاقة لا يُخزَّن إلا للبطاقات غير المسجلة (ليتمكن العميد
 *   من ربطها من السجل). البطاقات المعروفة نكتفي بمرجعها وآخر 4 خانات.
 * - فهرس TTL يحذف الأحداث تلقائياً بعد NFC_GATE_RETENTION_DAYS (الافتراضي 90 يوماً).
 * - أحداث القارئ المخزّنة أثناء انقطاع الشبكة تصل لاحقاً بـ method: "offline"،
 *   ولا تتكرر بفضل clientEventId.
 */
const mongoose = require("mongoose");

const retentionDays = (() => {
  const n = parseInt(process.env.NFC_GATE_RETENTION_DAYS || "90", 10);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : 90;
})();

const NfcGateEventSchema = new mongoose.Schema(
  {
    reader: { type: mongoose.Schema.Types.ObjectId, ref: "NfcReader", required: true },
    card: { type: mongoose.Schema.Types.ObjectId, ref: "NfcCard", default: null },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    uid: { type: String, default: null },       // للبطاقات غير المسجلة فقط
    uidSuffix: { type: String, default: null },
    direction: { type: String, enum: ["in", "out"], default: "in" },
    decision: { type: String, enum: ["allow", "deny"], required: true },
    reason: { type: String, default: null },
    method: { type: String, enum: ["online", "offline", "kiosk"], default: "online" },
    flags: { type: [String], default: [] },
    clientEventId: { type: String, default: null },
    clientAt: { type: Date, default: null },
    latencyMs: { type: Number, default: null },
    at: { type: Date, default: Date.now }
  },
  { collection: "nfc_gate_events" }
);

NfcGateEventSchema.index({ at: 1 }, { expireAfterSeconds: retentionDays * 24 * 3600 });
NfcGateEventSchema.index({ reader: 1, at: -1 });
NfcGateEventSchema.index({ user: 1, at: -1 });
NfcGateEventSchema.index(
  { clientEventId: 1 },
  { unique: true, partialFilterExpression: { clientEventId: { $type: "string" } } }
);

NfcGateEventSchema.statics.retentionDays = retentionDays;

module.exports = mongoose.model("NfcGateEvent", NfcGateEventSchema);
