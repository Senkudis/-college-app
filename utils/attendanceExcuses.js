/**
 * تطبيق أعذار الغياب المعتمدة على سجلات الحضور.
 *
 * القاعدة: العذر يحوّل "غائب" إلى "بعذر" فقط — لا يمسّ "حاضر" أبداً.
 * والحصص المعذورة لا تدخل في مقام نسبة الحضور (rateCounts).
 */
const Attendance = require("../models/Attendance");
const AttendanceExcuse = require("../models/AttendanceExcuse");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 31;

/** يحسب حاضر/المجموع مع استبعاد المعذور. entries = [{status}] أو حالات نصية */
function isCounted(status) { return status !== "excused"; }
function isPresent(status) { return status === "present" || status === "late"; }

function validRange(from, to) {
  if (!DATE_RE.test(from || "") || !DATE_RE.test(to || "")) return "صيغة التاريخ غير صحيحة";
  if (to < from) return "تاريخ النهاية قبل البداية";
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (days > MAX_RANGE_DAYS) return `المدة القصوى للعذر ${MAX_RANGE_DAYS} يوماً`;
  return null;
}

/** يحوّل غياب الطالب إلى "بعذر" في السجلات القائمة ضمن مدة العذر. يعيد عدد الحصص المتأثرة */
async function applyExcuse(excuse) {
  const filter = { date: { $gte: excuse.from, $lte: excuse.to }, "students.student": excuse.student };
  if (excuse.subject) filter.subject = excuse.subject;
  const records = await Attendance.find(filter).lean();
  let n = 0;
  for (const rec of records) {
    if (rec.date < excuse.from || rec.date > excuse.to) continue;
    let changed = false;
    const students = (rec.students || []).map(s => {
      if (String(s.student) === String(excuse.student) && s.status === "absent") { changed = true; n++; return { ...s, status: "excused" }; }
      return s;
    });
    if (changed) await Attendance.updateOne({ _id: rec._id }, { $set: { students } });
  }
  return n;
}

/** بعد حفظ سجل حضور (يدوي أو اعتماد NFC): طبّق الأعذار المعتمدة التي تغطي تاريخه */
async function applyToRecord(subject, date) {
  const excuses = await AttendanceExcuse.find({ status: "approved", from: { $lte: date }, to: { $gte: date } }).lean();
  const relevant = excuses.filter(e => e.from <= date && e.to >= date && (!e.subject || String(e.subject) === String(subject)));
  if (!relevant.length) return 0;
  const excused = new Set(relevant.map(e => String(e.student)));
  const rec = await Attendance.findOne({ subject, date }).lean();
  if (!rec) return 0;
  let n = 0;
  const students = (rec.students || []).map(s => {
    if (excused.has(String(s.student)) && s.status === "absent") { n++; return { ...s, status: "excused" }; }
    return s;
  });
  if (n) await Attendance.updateOne({ _id: rec._id }, { $set: { students } });
  return n;
}

module.exports = { isCounted, isPresent, validRange, applyExcuse, applyToRecord, MAX_RANGE_DAYS };
