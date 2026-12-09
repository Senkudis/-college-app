/** سجل تدقيق ميزة NFC: التعديلات اليدوية، تغيير حالة البطاقات، الاعتماد، الاستيراد. */
const mongoose = require("mongoose");

const NfcAuditSchema = new mongoose.Schema(
  {
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    action: { type: String, required: true },
    entity: { type: String, required: true },
    entityId: { type: String, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} }
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "nfc_audit" }
);

NfcAuditSchema.index({ entity: 1, entityId: 1, createdAt: -1 });

module.exports = mongoose.model("NfcAudit", NfcAuditSchema);
