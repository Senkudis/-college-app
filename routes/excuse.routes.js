/**
 * /api/excuses — أعذار الغياب.
 * الطالب يرفع العذر (مع مستند اختياري)، والعميد/المسؤول يعتمده أو يرفضه.
 * الاعتماد يحوّل غيابه ضمن المدة إلى "بعذر" فلا يُحسب في نسبة الحضور.
 */
const router = require("express").Router();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");

const auth = require("../middleware/auth.middleware");
const role = require("../middleware/role.middleware");
const { success, fail, serverError } = require("../utils/response");
const AttendanceExcuse = require("../models/AttendanceExcuse");
const Notification = require("../models/Notification");
const Subject = require("../models/Subject");
const excuses = require("../utils/attendanceExcuses");

const isStaff = (u) => (u?.roles || []).some(r => r === "dean" || r === "admin");
const isStudentLike = (u) => (u?.roles || []).some(r => r === "student" || r === "leader");

function excuseDir() {
  return process.env.EXCUSE_DIR || path.join(__dirname, "..", "uploads", "excuses");
}
const TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "application/pdf": ".pdf" };
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, Boolean(TYPES[file.mimetype]))
});

async function notify(req, userId, title, message) {
  try {
    const n = await Notification.create({ title, message, type: "normal", target: "custom", recipients: [String(userId)], createdBy: req.user?.id || null });
    req.app?.get("io")?.to(`user:${userId}`).emit("notification:new", { _id: n._id, title, message, type: n.type, createdAt: n.createdAt });
  } catch (e) { console.error("[Excuses] notify failed:", e.message); }
}

const view = (e) => ({
  _id: e._id,
  student: e.student && typeof e.student === "object" && e.student.name
    ? { _id: e.student._id, name: e.student.name, studentId: e.student.studentId || "", batch: e.student.batch?.name || "" }
    : e.student,
  from: e.from, to: e.to,
  subject: e.subject && typeof e.subject === "object" && e.subject.name ? { _id: e.subject._id, name: e.subject.name } : e.subject,
  reason: e.reason,
  hasFile: Boolean(e.file),
  fileType: e.fileType || "",
  status: e.status,
  reviewNote: e.reviewNote || "",
  reviewedAt: e.reviewedAt,
  appliedCount: e.appliedCount || 0,
  createdAt: e.createdAt
});

// رفع عذر (طالب)
router.post("/", auth, upload.single("file"), async (req, res) => {
  try {
    if (!isStudentLike(req.user)) return fail(res, "رفع الأعذار للطلاب فقط", 403);
    const from = String(req.body.from || "").trim();
    const to = String(req.body.to || from).trim();
    const reason = String(req.body.reason || "").trim().slice(0, 500);
    const bad = excuses.validRange(from, to);
    if (bad) return fail(res, bad);
    if (!reason) return fail(res, "اكتب سبب الغياب");
    let subject = null;
    if (req.body.subject) {
      const s = await Subject.findById(req.body.subject).select("_id").lean();
      if (!s) return fail(res, "المادة غير موجودة");
      subject = s._id;
    }
    const pendingCount = await AttendanceExcuse.countDocuments({ student: req.user.id, status: "pending" });
    if (pendingCount >= 10) return fail(res, "لديك أعذار كثيرة قيد المراجعة");

    let file = "", fileType = "";
    if (req.file) {
      fs.mkdirSync(excuseDir(), { recursive: true });
      file = crypto.randomBytes(16).toString("hex") + TYPES[req.file.mimetype];
      fileType = req.file.mimetype;
      fs.writeFileSync(path.join(excuseDir(), file), req.file.buffer);
    }
    const e = await AttendanceExcuse.create({ student: req.user.id, from, to, subject, reason, file, fileType });
    return success(res, { excuse: view(e) }, "أُرسل العذر للمراجعة", 201);
  } catch (err) { return serverError(res, err, "رفع عذر غياب"); }
});

// أعذاري
router.get("/mine", auth, async (req, res) => {
  try {
    const list = await AttendanceExcuse.find({ student: req.user.id }).populate("subject", "name").sort({ createdAt: -1 }).limit(50).lean();
    return success(res, { excuses: list.map(view) });
  } catch (err) { return serverError(res, err, "أعذاري"); }
});

// سحب عذر قيد المراجعة
router.delete("/:id", auth, async (req, res) => {
  try {
    const e = await AttendanceExcuse.findById(req.params.id);
    if (!e || String(e.student) !== String(req.user.id)) return fail(res, "العذر غير موجود", 404);
    if (e.status !== "pending") return fail(res, "لا يمكن سحب عذر بعد البتّ فيه", 409);
    if (e.file) { try { fs.unlinkSync(path.join(excuseDir(), path.basename(e.file))); } catch { /* */ } }
    await AttendanceExcuse.deleteOne({ _id: e._id });
    return success(res, {}, "سُحب العذر");
  } catch (err) { return serverError(res, err, "سحب عذر"); }
});

// قائمة الأعذار للإدارة
router.get("/", auth, role("dean", "admin"), async (req, res) => {
  try {
    const status = ["pending", "approved", "rejected"].includes(req.query.status) ? req.query.status : "pending";
    const list = await AttendanceExcuse.find({ status })
      .populate({ path: "student", select: "name studentId batch", populate: { path: "batch", select: "name" } })
      .populate("subject", "name")
      .sort({ createdAt: status === "pending" ? 1 : -1 })
      .limit(200)
      .lean();
    return success(res, { excuses: list.map(view) });
  } catch (err) { return serverError(res, err, "قائمة الأعذار"); }
});

// مستند العذر: لصاحبه وللإدارة فقط
router.get("/:id/file", auth, async (req, res) => {
  try {
    const e = await AttendanceExcuse.findById(req.params.id).lean();
    if (!e || !e.file) return res.status(404).end();
    if (String(e.student) !== String(req.user.id) && !isStaff(req.user)) return res.status(404).end();
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(e.fileType || "application/octet-stream");
    return res.sendFile(path.join(excuseDir(), path.basename(e.file)), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  } catch (err) { return serverError(res, err, "مستند العذر"); }
});

router.post("/:id/approve", auth, role("dean", "admin"), async (req, res) => {
  try {
    const e = await AttendanceExcuse.findById(req.params.id);
    if (!e) return fail(res, "العذر غير موجود", 404);
    if (e.status !== "pending") return fail(res, "بُتّ في هذا العذر مسبقاً", 409);
    e.status = "approved";
    e.reviewedBy = req.user.id;
    e.reviewedAt = new Date();
    e.reviewNote = String(req.body?.note || "").trim().slice(0, 500);
    e.appliedCount = await excuses.applyExcuse(e);
    await e.save();
    const range = e.from === e.to ? e.from : `${e.from} إلى ${e.to}`;
    await notify(req, e.student, "عذر الغياب", `اعتُمد عذر غيابك (${range}). الحصص المعذورة لا تُحسب في نسبة حضورك.`);
    return success(res, { excuse: view(e) }, `اعتُمد العذر (${e.appliedCount} حصة)`);
  } catch (err) { return serverError(res, err, "اعتماد عذر"); }
});

router.post("/:id/reject", auth, role("dean", "admin"), async (req, res) => {
  try {
    const note = String(req.body?.note || "").trim().slice(0, 500);
    if (!note) return fail(res, "اكتب سبب الرفض ليصل للطالب");
    const e = await AttendanceExcuse.findById(req.params.id);
    if (!e) return fail(res, "العذر غير موجود", 404);
    if (e.status !== "pending") return fail(res, "بُتّ في هذا العذر مسبقاً", 409);
    e.status = "rejected";
    e.reviewedBy = req.user.id;
    e.reviewedAt = new Date();
    e.reviewNote = note;
    await e.save();
    await notify(req, e.student, "عذر الغياب", `لم يُعتمد عذر غيابك: ${note}`);
    return success(res, { excuse: view(e) }, "رُفض العذر وأُبلغ الطالب");
  } catch (err) { return serverError(res, err, "رفض عذر"); }
});

module.exports = router;
