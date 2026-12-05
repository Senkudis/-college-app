/**
 * تذكير الدكتور بجلسات البطاقة غير المعتمدة.
 * الجلسة لا تدخل سجل الحضور الرسمي ولا نسب الحضور قبل «الاعتماد»، فجلسة
 * منسية تعني نسبة خاطئة لكل طلاب المحاضرة. نذكّر مرة واحدة بعد انتهاء
 * الجلسة بساعتين على الأقل.
 */
const NfcSession = require("../models/NfcSession");
const Notification = require("../models/Notification");
const Subject = require("../models/Subject");

const GRACE_MS = 2 * 60 * 60 * 1000;

async function remindUnapproved(now = Date.now(), io = null) {
  const cutoff = new Date(now - GRACE_MS);
  const sessions = await NfcSession.find({ status: { $in: ["open", "closed"] }, closesAt: { $lte: cutoff }, remindedAt: null }).lean();
  const due = sessions.filter(s => s.status !== "approved" && !s.remindedAt && new Date(s.closesAt).getTime() <= cutoff.getTime());
  const byDoctor = new Map();
  for (const s of due) {
    const k = String(s.doctor);
    if (!byDoctor.has(k)) byDoctor.set(k, []);
    byDoctor.get(k).push(s);
  }
  let sent = 0;
  for (const [doctor, list] of byDoctor) {
    const subjects = await Subject.find({ _id: { $in: list.map(s => s.subject) } }).select("name").lean();
    const names = [...new Set(subjects.map(s => s.name))].join("، ");
    const message = list.length === 1
      ? `جلسة الحضور بالبطاقة لمادة ${names} بتاريخ ${list[0].date} لم تُعتمد بعد، فلا تدخل في سجل الحضور ولا في نسب الطلاب. افتح «الحضور بالبطاقة» واعتمدها.`
      : `${list.length} جلسات حضور بالبطاقة (${names}) لم تُعتمد بعد، فلا تدخل في سجل الحضور ولا في نسب الطلاب. افتح «الحضور بالبطاقة» واعتمدها.`;
    try {
      const n = await Notification.create({ title: "جلسات بطاقة بانتظار الاعتماد", message, type: "normal", target: "custom", recipients: [doctor], createdBy: null });
      io?.to(`user:${doctor}`).emit("notification:new", { _id: n._id, title: n.title, message, type: n.type, createdAt: n.createdAt });
      sent++;
    } catch (e) { console.error("[NFC] reminder failed:", e.message); continue; }
    await NfcSession.updateMany({ _id: { $in: list.map(s => s._id) } }, { $set: { remindedAt: new Date(now) } });
  }
  return { sessions: due.length, doctors: sent };
}

module.exports = { remindUnapproved, GRACE_MS };
