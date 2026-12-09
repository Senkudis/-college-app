/**
 * utils/attendanceAlerts.js
 * إشعارات نسبة الحضور المنخفضة بعد رصد حصة.
 *
 * نُقلت كما هي من مسار POST /api/attendance كي يستدعيها أيضاً اعتماد جلسات
 * الحضور بالبطاقة (NFC) — فالطالب الغائب يتلقى التحذير نفسه أياً كانت طريقة
 * الرصد. لا تغيير في السلوك: النسبة من كل سجلات الطالب، والتحذير تحت 75%.
 */
const Attendance = require("../models/Attendance");
const Notification = require("../models/Notification");

async function notifyLowAttendance(io, absentStudentIds) {
  for (const studentId of absentStudentIds || []) {
    try {
      const allRecords = await Attendance.find({ 'students.student': studentId }).lean();
      let total = 0, present = 0;
      for (const rec of allRecords) {
        const entry = rec.students?.find(s => s.student && s.student.toString() === studentId);
        if (entry?.status === 'excused') continue; // الحصة المعذورة لا تُحسب
        total++;
        if (entry && (entry.status === 'present' || entry.status === 'late')) present++;
      }
      if (total === 0) continue;
      const rate = Math.round((present / total) * 100);
      const absenceRate = 100 - rate;

      // نرسل إشعاراً إذا تجاوز الغياب 25% (أي الحضور أقل من 75%)
      if (rate < 75) {
        const isWarning = rate < 60; // خطر حرج أقل من 60%
        const notif = await Notification.create({
          title: isWarning ? 'تحذير: نسبة غياب حرجة' : 'تنبيه: نسبة حضور منخفضة',
          message: `نسبة حضورك الحالية هي ${rate}% (غياب ${absenceRate}%). الحد الأدنى المطلوب 75%. يرجى الالتزام بتسجيل الحضور.`,
          type: 'normal',
          target: 'custom',
          recipients: [studentId],
          createdBy: null
        });
        if (io) {
          io.to(`user:${studentId}`).emit('notification:new', {
            _id: notif._id,
            title: notif.title,
            message: notif.message,
            type: notif.type,
            createdAt: notif.createdAt
          });
        }
      }
    } catch (notifErr) {
      // لا نفشل بسبب خطأ إشعار فردي
      console.error('[Attendance] فشل إشعار الغياب:', notifErr.message);
    }
  }
}

module.exports = { notifyLowAttendance };
