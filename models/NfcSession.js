/**
 * جلسة حضور بالبطاقة يفتحها الدكتور لمادة.
 * عند الاعتماد تُدمج نتيجتها في سجل Attendance القائم لنفس (المادة، اليوم)،
 * فتعمل النسب والتحذيرات والتقارير الحالية دون أي تعديل عليها.
 */
const mongoose = require("mongoose");

const ManualSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["present", "absent"], required: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    note: { type: String, maxlength: 200, default: "" },
    at: { type: Date, default: Date.now }
  },
  { _id: false }
);

const NfcSessionSchema = new mongoose.Schema(
  {
    subject: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", required: true },
    lecture: { type: mongoose.Schema.Types.ObjectId, ref: "Lecture", default: null },
    doctor: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }, // من فتح الجلسة
    date: { type: String, required: true }, // YYYY-MM-DD بتوقيت الكلية — مفتاح سجل Attendance
    openedAt: { type: Date, default: Date.now },
    closesAt: { type: Date, required: true },
    closedAt: { type: Date, default: null },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    status: { type: String, enum: ["open", "closed", "approved"], default: "open" },
    mode: { type: String, enum: ["entry", "entry_exit"], default: "entry" },
    allowQr: { type: Boolean, default: true },
    delegates: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    manual: [ManualSchema],
    // آخر تذكير للدكتور بأن الجلسة لم تُعتمد (لا تدخل سجل الحضور قبل الاعتماد)
    remindedAt: { type: Date, default: null }
  },
  { timestamps: true, collection: "nfc_sessions" }
);

NfcSessionSchema.index({ subject: 1, status: 1 });
NfcSessionSchema.index({ doctor: 1, createdAt: -1 });

module.exports = mongoose.model("NfcSession", NfcSessionSchema);
