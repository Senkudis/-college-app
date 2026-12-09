const router = require("express").Router();
const mongoose = require("mongoose");
const Attendance = require("../models/Attendance");
const User = require("../models/User");
const Subject = require("../models/Subject");
const auth = require("../middleware/auth.middleware");
const role = require("../middleware/role.middleware");
const { verifySubjectAccess } = require("../middleware/ownership.middleware");
const { success, fail, notFound, serverError } = require("../utils/response");
const { notifyLowAttendance } = require("../utils/attendanceAlerts");
const excuses = require("../utils/attendanceExcuses");

function canAccessSubject(user, subject) {
  if (!subject) return false;
  if (user.roles.includes("dean") || user.roles.includes("admin")) return true;
  const subjectDoctor = subject.doctor?._id || subject.doctor;
  if (user.roles.includes("doctor")) {
    return String(subjectDoctor || "") === String(user.id);
  }
  if (user.roles.includes("leader")) {
    const leaderBatch = user.batch && String(user.batch);
    return Boolean(leaderBatch && (subject.batches || []).some(batch => String(batch?._id || batch) === leaderBatch));
  }
  return false;
}

// ── GET /api/attendance/export ──────────────────────────────────────────────
// تصدير كشف الحضور بصيغة CSV / Excel مع دعم اللغة العربية UTF-8 BOM
router.get("/export", auth, role("dean", "doctor", "leader", "admin"), async (req, res) => {
  try {
    const { subjectId, date } = req.query;
    const isDeanOrAdmin = req.user.roles.includes("dean") || req.user.roles.includes("admin");
    if (!isDeanOrAdmin && !subjectId) {
      return fail(res, "معرف المادة مطلوب", 400);
    }
    if (!isDeanOrAdmin && subjectId) {
      const subject = await Subject.findById(subjectId).select("doctor batches").lean();
      if (!canAccessSubject(req.user, subject)) {
        return fail(res, "غير مصرح لك بتصدير حضور هذه المادة", 403);
      }
    }
    let query = {};

    if (subjectId && mongoose.Types.ObjectId.isValid(subjectId)) {
      query.subject = subjectId;
    }
    if (date) {
      query.date = date;
    }

    const records = await Attendance.find(query)
      .populate('subject', 'name code')
      .populate('students.student', 'name email batch')
      .lean();

    let csv = '\uFEFFالاسم,البريد الإلكتروني,المادة,التاريخ,الحالة\n';

    function sanitizeCsvCell(val) {
      let str = String(val || '').replace(/"/g, '""');
      if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
      return `"${str}"`;
    }

    records.forEach(rec => {
      const subjName = rec.subject?.name || 'مادة';
      const dateStr = rec.date ? new Date(rec.date).toLocaleDateString('ar-EG-u-nu-latn') : '';
      (rec.students || []).forEach(s => {
        const studentName = s.student?.name || 'طالب';
        const studentEmail = s.student?.email || '';
        const statusStr = s.status === 'present' ? 'حاضر' : s.status === 'late' ? 'متأخر' : 'غائب';
        csv += `${sanitizeCsvCell(studentName)},${sanitizeCsvCell(studentEmail)},${sanitizeCsvCell(subjName)},${sanitizeCsvCell(dateStr)},${sanitizeCsvCell(statusStr)}\n`;
      });
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance_report.csv"');
    res.send(csv);
  } catch (err) {
    console.error('[Attendance Export] Error:', err);
    serverError(res, err, 'تصدير كشف الحضور');
  }
});

// جلب قائمة الطلاب لتسجيل الحضور
router.get("/students", auth, role("dean", "doctor", "leader", "admin"), async (req, res, next) => {
  if (req.query.subject) {
    return verifySubjectAccess(req, res, next);
  }
  next();
}, async (req, res) => {
  try {
    const { subject } = req.query;
    const isDeanOrAdmin = req.user.roles.includes("dean") || req.user.roles.includes("admin");
    if (!subject && !isDeanOrAdmin) {
      return fail(res, "معرف المادة مطلوب", 400);
    }
    let filter = { roles: { $in: ["student", "leader"] }, isActive: true, deletedAt: null };

    if (subject) {
      const subj = req.subject; // تم تعيينها بواسطة الميدل وير
      if (subj && subj.batches && subj.batches.length > 0) {
        filter.batch = { $in: subj.batches };
      }
    }
    
    const students = await User.find(filter).select("name email batch").populate("batch", "name code");
    res.json(students);
  } catch (err) {
    serverError(res, err, "جلب الطلاب لتسجيل الحضور");
  }
});

// تسجيل أو تحديث الحضور
router.post("/", auth, role("dean", "doctor", "leader", "admin"), verifySubjectAccess, async (req, res) => {
  const { subject, date, students } = req.body;
  if (!subject || !date || !Array.isArray(students)) {
    return fail(res, "المادة والتاريخ وقائمة الطلاب مطلوبة", 400);
  }
  /* التاريخ نص YYYY-MM-DD هو مفتاح الحصة: "2026-10-5" و"2026-10-05" كانا
     يُنشئان حصتين لليوم نفسه فتُحسب الحصة مرتين في نسب الغياب. */
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(new Date(date).getTime())) {
    return fail(res, "صيغة التاريخ يجب أن تكون YYYY-MM-DD", 400);
  }
  const todayStr = new Date(Date.now() + 14 * 3600 * 1000).toISOString().slice(0, 10);
  if (date > todayStr) {
    return fail(res, "لا يمكن رصد الحضور لتاريخ مستقبلي", 400);
  }
  try {
    /* findOneAndUpdate لا يشغّل مدققات المخطط افتراضياً — أي حالة كانت تُحفظ.
       ونقصر القائمة على طلاب دفعات المادة (بلا تكرار) كي لا يُرصد غريب عنها. */
    const subjectBatches = (req.subject?.batches || []).map(String);
    const allowedStudents = new Set((await User.find({
      roles: { $in: ["student", "leader"] },
      ...(subjectBatches.length ? { batch: { $in: subjectBatches } } : {})
    }).select("_id").lean()).map(u => String(u._id)));

    const seen = new Set();
    const cleanStudents = [];
    for (const entry of students) {
      const sid = String(entry?.student || entry?.studentId || "");
      if (!mongoose.Types.ObjectId.isValid(sid) || seen.has(sid) || !allowedStudents.has(sid)) continue;
      // "بعذر" لا يُرصد يدوياً: يُعاد غائباً ثم تطبّقه الأعذار المعتمدة بعد الحفظ
      const st = entry.status === "excused" ? "absent" : entry.status;
      if (!["present", "absent"].includes(st)) {
        return fail(res, "حالة الحضور يجب أن تكون حاضر أو غائب", 400);
      }
      seen.add(sid);
      cleanStudents.push({ student: sid, status: st });
    }
    if (!cleanStudents.length) {
      return fail(res, "لا يوجد طلاب صالحون في قائمة الحضور لهذه المادة", 400);
    }

    /* المفتاح صار (المادة، التاريخ) ليطابق الفهرس الفريد الجديد: الرصد
       الثاني لنفس الحصة يحدّث السجل القائم بدل أن يُنشئ سجلاً موازياً،
       ونحتفظ بآخر من عدّله. */
    // الرصد السابق لنفس الحصة: تعديله لا يعيد تحذير من كان غائباً أصلاً
    const previous = await Attendance.findOne({ subject, date }).select("students").lean();
    req.previouslyAbsent = new Set((previous?.students || []).filter(s => s.status === "absent").map(s => String(s.student)));

    let attendance = await Attendance.findOneAndUpdate(
      { subject, date },
      { students: cleanStudents, recordedBy: req.user.id },
      { upsert: true, returnDocument: 'after', runValidators: true }
    );
    // الأعذار المعتمدة تغلب "غائب" (ولا تمسّ "حاضر") — والمعذور لا يُنذَر
    if (await excuses.applyToRecord(subject, date)) {
      attendance = await Attendance.findOne({ subject, date });
    }
    req.body.students = (attendance?.students || cleanStudents).map(s => ({ student: String(s.student), status: s.status }));
    res.json(attendance);
  } catch (err) {
    return serverError(res, err, "تسجيل الحضور");
  }

  /* الإشعارات في كتلة try مستقلة بعد إرسال الرد.
     كانت داخل نفس الـtry، فأي خطأ هنا (قائمة students مشوّهة مثلاً) يصل إلى
     serverError بعد أن أُرسلت الترويسات فيسقط الطلب بـ
     ERR_HTTP_HEADERS_SENT في السجل دون أن يلاحظ العميل شيئاً. */
  try {
    // ====== إشعارات الغياب — بعد إرسال الاستجابة مباشرة للتجنب التأخير ======
    // الطلاب الغائبون في هذا التسجيل
    const absentStudentIds = (req.body.students || [])
      .filter(s => s && s.status === 'absent')
      .map(s => (s.student || s.studentId || s).toString())
      .filter(id => !req.previouslyAbsent?.has(id));

    if (absentStudentIds.length > 0) {
      await notifyLowAttendance(req.app?.get('io'), absentStudentIds);
    }
  } catch (err) {
    // الرد أُرسل بالفعل — نسجّل فقط ولا نحاول الرد ثانية
    console.error('[Attendance] فشل معالجة إشعارات الغياب:', err.message);
  }
});

// جلب سجلات الحضور الخاصة بالمستخدم الحالي
router.get("/history", auth, role("student", "dean", "doctor", "leader", "admin"), async (req, res) => {
  try {
    /* الليدر طالب يحضر المحاضرات كذلك. فحص "student" وحده كان يُسقطه في
       فرع الطاقم فيرى ما رصده هو لا حضوره هو — أي أنه لم يستطع قط الاطّلاع
       على سجل غيابه رغم أن نسبته تُحتسب عليه كأي طالب. */
    const isStudentLike = req.user.roles.includes("student") || req.user.roles.includes("leader");
    if (isStudentLike) {
      // للطالب والليدر: جلب جميع الأيام التي سُجل فيها حضوره أو غيابه
      const records = await Attendance.find({ "students.student": req.user.id })
        .populate("subject", "name")
        .sort({ date: -1 });
        
      const history = records.map(record => {
        const studentRecord = (record.students || []).find(s => s.student && s.student.toString() === req.user.id);
        return {
          _id: record._id,
          date: record.date,
          subject: record.subject,
          status: studentRecord ? studentRecord.status : "absent"
        };
      });
      return res.json(history);
    } else {
      // للمسؤولين/الأساتذة: جلب السجلات التي قاموا بتسجيلها
      const history = await Attendance.find({ recordedBy: req.user.id })
        .populate("subject", "name")
        .sort({ date: -1 });
      return res.json(history);
    }
  } catch (err) {
    serverError(res, err, "جلب سجلات الحضور");
  }
});

// ملخص حضور طالب محدد (dean/doctor/leader أو الطالب نفسه)
router.get("/summary/:studentId", auth, async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return fail(res, "معرف الطالب غير صالح", 400);
    }
    const isDeanOrAdmin = req.user.roles.includes("dean") || req.user.roles.includes("admin");
    const isDoctorOrLeader = req.user.roles.includes("doctor") || req.user.roles.includes("leader");
    const isSelf = req.user.id === studentId;

    if (!isDeanOrAdmin && !isDoctorOrLeader && !isSelf) {
      return fail(res, "ليس لديك صلاحية الوصول", 403);
    }
    if (!isDeanOrAdmin && !isSelf) {
      const targetStudent = await User.findById(studentId).select("batch").lean();
      let permitted = false;
      if (req.user.roles.includes("leader")) {
        permitted = Boolean(targetStudent?.batch && req.user.batch && String(targetStudent.batch) === String(req.user.batch));
      } else if (req.user.roles.includes("doctor")) {
        const doctorSubjects = await Subject.find({ doctor: req.user.id }).select("batches").lean();
        permitted = doctorSubjects.some(subject => (subject.batches || []).some(batch => String(batch) === String(targetStudent?.batch)));
      }
      if (!permitted) return fail(res, "ليس لديك صلاحية الوصول", 403);
    }

    // جلب جميع سجلات الحضور التي يظهر فيها الطالب
    const records = await Attendance.find({ "students.student": studentId })
      .populate("subject", "name code")
      .lean();

    let totalSessions = 0;
    let presentCount = 0;
    let excusedCount = 0;
    const bySubject = {};

    for (const record of records) {
      const studentEntry = (record.students || []).find(s => s.student && s.student.toString() === studentId);
      const status = studentEntry ? studentEntry.status : "absent";
      const subjectId = record.subject?._id?.toString();
      const subjectName = record.subject?.name || "غير محدد";

      if (!bySubject[subjectId]) {
        bySubject[subjectId] = { name: subjectName, total: 0, present: 0, excused: 0 };
      }
      // الحصة المعذورة لا تُحسب في المقام
      if (status === "excused") { bySubject[subjectId].excused++; excusedCount++; continue; }
      bySubject[subjectId].total++;
      totalSessions++;
      if (status === "present") {
        bySubject[subjectId].present++;
        presentCount++;
      }
    }

    const overallRate = totalSessions > 0 ? Math.round((presentCount / totalSessions) * 100) : null;
    const isAtRisk = overallRate !== null && overallRate < 75;

    const subjectBreakdown = Object.values(bySubject).map(s => ({
      ...s,
      rate: s.total > 0 ? Math.round((s.present / s.total) * 100) : null
    }));

    return res.json({
      success: true,
      studentId,
      totalSessions,
      presentCount,
      absentCount: totalSessions - presentCount,
      excusedCount,
      overallRate,
      isAtRisk,
      threshold: 75,
      bySubject: subjectBreakdown
    });
  } catch (err) {
    serverError(res, err, "جلب ملخص الحضور");
  }
});

// تقرير حضور كامل لدفعة (dean/doctor/leader) مع كشف الطلاب المنذرين
router.get("/batch-report", auth, role("dean", "doctor", "leader", "admin"), async (req, res) => {
  try {
    const { batchId } = req.query;
    if (!batchId) {
      return fail(res, "معرف الدفعة مطلوب", 400);
    }
    if (!mongoose.Types.ObjectId.isValid(batchId)) {
      return fail(res, "معرف الدفعة غير صالح", 400);
    }

    const isDeanLevel = req.user.roles.includes("dean") || req.user.roles.includes("admin");
    if (!isDeanLevel) {
      const me = await User.findById(req.user.id).select("batch batches").lean();
      const owned = [
        ...(me?.batches || []).map(b => b && b.toString()),
        me?.batch && me.batch.toString()
      ].filter(Boolean);
      if (req.user.roles.includes("doctor")) {
        const doctorSubjects = await Subject.find({ doctor: req.user.id }).select("batches").lean();
        doctorSubjects.forEach(subject => {
          (subject.batches || []).forEach(batch => owned.push(batch.toString()));
        });
      }
      if (!owned.includes(batchId.toString())) {
        return fail(res, "غير مصرح لك بتقرير هذه الدفعة", 403);
      }
    }

    const students = await User.find({
      batch: batchId,
      roles: { $in: ["student", "leader"] },
      isActive: true
    }).select("name email").lean();

    const studentIds = students.map(s => s._id.toString());
    const records = await Attendance.find({
      "students.student": { $in: studentIds }
    }).lean();

    const statsMap = {};
    for (const student of students) {
      statsMap[student._id.toString()] = { student, total: 0, present: 0 };
    }

    for (const record of records) {
      for (const entry of (record.students || [])) {
        if (!entry || !entry.student) continue;
        const sid = entry.student.toString();
        if (!statsMap[sid]) continue;
        if (entry.status === "excused") continue;
        statsMap[sid].total++;
        if (entry.status === "present") statsMap[sid].present++;
      }
    }

    const results = Object.values(statsMap).map(item => {
      const rate = item.total > 0 ? Math.round((item.present / item.total) * 100) : null;
      return {
        student: item.student,
        totalSessions: item.total,
        presentCount: item.present,
        attendanceRate: rate,
        isAtRisk: rate !== null && rate < 75
      };
    }).sort((a, b) => (a.attendanceRate ?? 100) - (b.attendanceRate ?? 100));

    const atRisk = results.filter(r => r.isAtRisk);

    return res.json({
      success: true,
      batchId,
      totalStudents: students.length,
      atRiskCount: atRisk.length,
      threshold: 75,
      students: results,
      atRiskStudents: atRisk
    });
  } catch (err) {
    serverError(res, err, "جلب تقرير الحضور");
  }
});

/* نسب الحضور الحية لمادة واحدة — شاشة الدكتور.
   المصدر الوحيد هو سجل Attendance الرسمي (الرصد اليدوي + جلسات NFC المعتمدة).
   جلسات NFC غير المعتمدة لا تدخل النسبة بعد، فنعيد عددها ليظهر تنبيه للدكتور
   بدل أن يظن أن النسبة ناقصة أو خاطئة. والحصص المعذورة خارج المقام. */
const RATE_RED = 75, RATE_AMBER = 85;
router.get("/subject-rates", auth, role("dean", "doctor", "leader", "admin"), verifySubjectAccess, async (req, res) => {
  try {
    const subject = req.subject;
    const subjectId = String(subject._id);
    const batches = (subject.batches || []).map(String);
    const [students, records, subjectDoc] = await Promise.all([
      User.find({ roles: { $in: ["student", "leader"] }, isActive: true, ...(batches.length ? { batch: { $in: batches } } : {}) })
        .select("name studentId batch").populate("batch", "name").lean(),
      Attendance.find({ subject: subjectId }).select("date students updatedAt").lean(),
      require("../models/Subject").findById(subjectId).select("name").lean()
    ]);
    records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const recent = records.slice(-8);
    const NfcSession = require("../models/NfcSession");
    const pendingNfc = (await NfcSession.find({ subject: subjectId, status: { $in: ["open", "closed"] } }).select("date status").lean())
      .map(s => ({ date: s.date, status: s.status }));

    const rows = students.map(st => {
      const id = String(st._id);
      let present = 0, absent = 0, excused = 0;
      const last = [];
      for (const rec of records) {
        const e = (rec.students || []).find(x => String(x.student) === id);
        const status = e ? e.status : null; // null = لم يكن مسجلاً يومها (طالب أُضيف لاحقاً)
        if (status === "present") present++;
        else if (status === "excused") excused++;
        else if (status === "absent") absent++;
        if (recent.includes(rec)) last.push(status || "none");
      }
      const counted = present + absent;
      const rate = counted ? Math.round((present / counted) * 100) : null;
      return {
        _id: id, name: st.name, studentId: st.studentId || "", batch: st.batch?.name || "",
        present, absent, excused, counted, rate,
        level: rate === null ? "none" : rate < RATE_RED ? "danger" : rate < RATE_AMBER ? "warning" : "ok",
        last
      };
    }).sort((a, b) => (a.rate ?? 101) - (b.rate ?? 101) || a.name.localeCompare(b.name, "ar"));

    const rated = rows.filter(r => r.rate !== null);
    return success(res, {
      subject: { _id: subjectId, name: subjectDoc?.name || "" },
      sessions: records.length,
      lastSessionDate: records.length ? records[records.length - 1].date : null,
      recentDates: recent.map(r => r.date),
      thresholds: { red: RATE_RED, amber: RATE_AMBER },
      average: rated.length ? Math.round(rated.reduce((s, r) => s + r.rate, 0) / rated.length) : null,
      atRisk: rows.filter(r => r.level === "danger").length,
      warning: rows.filter(r => r.level === "warning").length,
      pendingNfc,
      students: rows,
      generatedAt: new Date()
    });
  } catch (err) {
    return serverError(res, err, "نسب حضور المادة");
  }
});

// جلب سجل حضور محدد
router.get("/:id", auth, role("dean", "doctor", "leader", "admin"), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return fail(res, "معرف السجل غير صالح", 400);
    }
    const record = await Attendance.findById(req.params.id)
      .populate("subject", "name doctor batches")
      .populate("students.student", "name email");
    if (!record) return notFound(res, "السجل غير موجود");
    const isDeanOrAdmin = req.user.roles.includes("dean") || req.user.roles.includes("admin");
    if (!isDeanOrAdmin && !canAccessSubject(req.user, record.subject)) {
      return fail(res, "غير مصرح لك بهذا السجل", 403);
    }
    res.json(record);
  } catch (err) {
    serverError(res, err, "جلب سجل الحضور");
  }
});

module.exports = router;
