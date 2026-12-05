const mongoose = require("mongoose");

/* عذر غياب يرفعه الطالب وتعتمده الإدارة.
   عند الاعتماد تتحوّل حالة الطالب في سجلات الحضور ضمن المدة من "absent" إلى
   "excused"، وتُستبعد الحصص المعذورة من مقام نسبة الحضور (فلا تُحسب له ولا
   عليه). السجلات التي تُرصد لاحقاً ضمن المدة يُطبَّق عليها العذر عند حفظها
   (utils/attendanceExcuses.applyToRecord). */
const AttendanceExcuseSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    from: { type: String, required: true }, // YYYY-MM-DD
    to: { type: String, required: true },   // YYYY-MM-DD (يساوي from ليوم واحد)
    // null = كل المواد في تلك الأيام
    subject: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", default: null },
    reason: { type: String, required: true, maxlength: 500 },
    file: { type: String, default: "" }, // اسم الملف في uploads/excuses (خاص)
    fileType: { type: String, default: "" },
    status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending", index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: "", maxlength: 500 },
    // كم حصة تحوّلت إلى "بعذر" عند الاعتماد (للعرض والتدقيق)
    appliedCount: { type: Number, default: 0 }
  },
  { timestamps: true }
);

module.exports = mongoose.model("AttendanceExcuse", AttendanceExcuseSchema);
