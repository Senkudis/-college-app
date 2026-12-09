/**
 * excuses.test.js — أعذار الغياب: الطالب يرفع، العميد يعتمد، والحصة المعذورة
 * لا تُحسب في نسبة الحضور.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const mongoose = require("mongoose");
process.env.EXCUSE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "excuses-"));
const { resetDB, startServer, stopServer, seedUser } = require("./test-helper");

let baseUrl, deanToken, studentToken, studentId, otherToken, doctorToken;
const batchId = "6688f444e444444444444444";
const subjectId = "6688f444e444444444444445";
const subject2 = "6688f444e444444444444446";

async function api(p, { method = "GET", token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(baseUrl + p, { method, headers, body: payload });
  const t = await r.text(); let data = {}; try { data = JSON.parse(t); } catch { /* */ }
  return { status: r.status, data, raw: t, type: r.headers.get("content-type") };
}
const fd = (o, file) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.append(k, v); if (file) f.append("file", file.blob, file.name); return f; };
const statusOf = async (subj, date) => {
  const rec = await mongoose.model("Attendance").findOne({ subject: subj, date }).lean();
  return rec?.students.find(s => String(s.student) === studentId)?.status;
};

test.before(async () => {
  const s = await startServer();
  baseUrl = `http://localhost:${s.port}`;
  resetDB();
  await mongoose.model("Batch").create({ _id: batchId, name: "دفعة الأعذار", code: "EX26", status: "active" });
  const dean = await seedUser("Dean Ex", "dean.ex@college.edu", "password123", "dean"); deanToken = dean.token;
  const doc = await seedUser("Doc Ex", "doc.ex@college.edu", "password123", "doctor"); doctorToken = doc.token;
  const st = await seedUser("Student Ex", "student.ex@college.edu", "123456", "student", { batch: batchId });
  studentToken = st.token; studentId = String(st.user._id);
  const ot = await seedUser("Other Ex", "other.ex@college.edu", "123456", "student", { batch: batchId }); otherToken = ot.token;
  await mongoose.model("Subject").create({ _id: subjectId, name: "شبكات", level: "1", doctor: doc.user._id, batches: [batchId] });
  await mongoose.model("Subject").create({ _id: subject2, name: "برمجة", level: "1", doctor: doc.user._id, batches: [batchId] });
  const A = mongoose.model("Attendance");
  await A.create({ subject: subjectId, date: "2026-11-01", recordedBy: doc.user._id, students: [{ student: studentId, status: "absent" }] });
  await A.create({ subject: subjectId, date: "2026-11-02", recordedBy: doc.user._id, students: [{ student: studentId, status: "present" }] });
  await A.create({ subject: subject2, date: "2026-11-01", recordedBy: doc.user._id, students: [{ student: studentId, status: "absent" }] });
});
test.after(async () => { await stopServer(); });

let excuseId;
test.describe("Attendance excuses", () => {
  test("staff cannot submit; a student submits with a document", async () => {
    const no = await api("/api/excuses", { method: "POST", token: doctorToken, form: fd({ from: "2026-11-01", reason: "x" }) });
    assert.strictEqual(no.status, 403);
    const blob = new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
    const r = await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "2026-11-01", to: "2026-11-01", subject: subjectId, reason: "مرض" }, { blob, name: "a.jpg" }) });
    assert.strictEqual(r.status, 201, r.raw);
    assert.strictEqual(r.data.data.excuse.hasFile, true);
    excuseId = r.data.data.excuse._id;
  });

  test("validates dates and reason", async () => {
    assert.strictEqual((await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "bad", reason: "x" }) })).status, 400);
    assert.strictEqual((await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "2026-11-05", to: "2026-11-01", reason: "x" }) })).status, 400);
    assert.strictEqual((await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "2026-11-01" }) })).status, 400);
  });

  test("the document is visible to its owner and the dean only", async () => {
    assert.strictEqual((await api(`/api/excuses/${excuseId}/file`, { token: studentToken })).status, 200);
    assert.strictEqual((await api(`/api/excuses/${excuseId}/file`, { token: deanToken })).status, 200);
    assert.strictEqual((await api(`/api/excuses/${excuseId}/file`, { token: otherToken })).status, 404);
    assert.strictEqual((await api(`/api/excuses/${excuseId}/file`, { token: doctorToken })).status, 404);
  });

  test("only dean/admin list and decide", async () => {
    assert.strictEqual((await api("/api/excuses", { token: studentToken })).status, 403);
    const l = await api("/api/excuses", { token: deanToken });
    assert.strictEqual(l.status, 200);
    assert.ok(l.data.data.excuses.some(e => e._id === excuseId));
  });

  test("approval turns the absence into excused, only for that subject", async () => {
    const r = await api(`/api/excuses/${excuseId}/approve`, { method: "POST", token: deanToken, body: {} });
    assert.strictEqual(r.status, 200, r.raw);
    assert.strictEqual(r.data.data.excuse.appliedCount, 1);
    assert.strictEqual(await statusOf(subjectId, "2026-11-01"), "excused");
    assert.strictEqual(await statusOf(subject2, "2026-11-01"), "absent", "other subject untouched");
    assert.strictEqual(await statusOf(subjectId, "2026-11-02"), "present");
    const again = await api(`/api/excuses/${excuseId}/approve`, { method: "POST", token: deanToken, body: {} });
    assert.strictEqual(again.status, 409);
  });

  test("excused sessions leave the rate's denominator", async () => {
    const r = await api(`/api/attendance/summary/${studentId}`, { token: deanToken });
    assert.strictEqual(r.status, 200, r.raw);
    const d = r.data.data || r.data;
    // شبكات: حصة حاضر + حصة معذورة ⇒ 1/1. برمجة: غائب ⇒ 0/1. الإجمالي 1/2
    assert.strictEqual(d.totalSessions, 2);
    assert.strictEqual(d.presentCount, 1);
    assert.strictEqual(d.excusedCount, 1);
  });

  test("a session recorded later inside an approved range is excused on save", async () => {
    const e = await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "2026-11-10", to: "2026-11-12", reason: "سفر رسمي" }) });
    await api(`/api/excuses/${e.data.data.excuse._id}/approve`, { method: "POST", token: deanToken, body: {} });
    const save = await api("/api/attendance", { method: "POST", token: doctorToken, body: { subject: subject2, date: "2026-11-11", students: [{ student: studentId, status: "absent" }] } });
    assert.ok(save.status < 300, save.raw);
    assert.strictEqual(await statusOf(subject2, "2026-11-11"), "excused");
    // "حاضر" لا يمسّه العذر
    await api("/api/attendance", { method: "POST", token: doctorToken, body: { subject: subjectId, date: "2026-11-12", students: [{ student: studentId, status: "present" }] } });
    assert.strictEqual(await statusOf(subjectId, "2026-11-12"), "present");
  });

  test("rejection needs a note and notifies the student; withdraw works only while pending", async () => {
    const e = await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "2026-11-01", reason: "ظرف" }) });
    const id = e.data.data.excuse._id;
    assert.strictEqual((await api(`/api/excuses/${id}/reject`, { method: "POST", token: deanToken, body: {} })).status, 400);
    assert.strictEqual((await api(`/api/excuses/${id}/reject`, { method: "POST", token: deanToken, body: { note: "بدون مستند" } })).status, 200);
    const notes = await mongoose.model("Notification").find({ recipients: studentId });
    assert.ok(notes.some(n => n.message.includes("بدون مستند")));
    assert.strictEqual((await api(`/api/excuses/${id}`, { method: "DELETE", token: studentToken })).status, 409);
    const p = await api("/api/excuses", { method: "POST", token: studentToken, form: fd({ from: "2026-11-03", reason: "x" }) });
    assert.strictEqual((await api(`/api/excuses/${p.data.data.excuse._id}`, { method: "DELETE", token: otherToken })).status, 404);
    assert.strictEqual((await api(`/api/excuses/${p.data.data.excuse._id}`, { method: "DELETE", token: studentToken })).status, 200);
  });
});

test.describe("Subject attendance rates (doctor live list)", () => {
  test("rates exclude excused sessions, sort lowest first, and need subject access", async () => {
    const r = await api(`/api/attendance/subject-rates?subject=${subjectId}`, { token: doctorToken });
    assert.strictEqual(r.status, 200, r.raw);
    const d = r.data.data;
    assert.strictEqual(d.subject.name, "شبكات");
    const me = d.students.find(s => s._id === studentId);
    assert.ok(me);
    assert.ok(me.excused >= 1);
    assert.strictEqual(me.counted, me.present + me.absent);
    const rates = d.students.filter(s => s.rate !== null).map(s => s.rate);
    assert.deepStrictEqual(rates, [...rates].sort((a, b) => a - b));
    assert.strictEqual((await api(`/api/attendance/subject-rates?subject=${subjectId}`, { token: studentToken })).status, 403);
  });

  test("unapproved card sessions are reported, and their doctor is reminded once", async () => {
    const S = mongoose.model("NfcSession");
    const doc = await mongoose.model("User").findOne({ email: "doc.ex@college.edu" });
    await S.create({ subject: subjectId, doctor: doc._id, date: "2026-11-20", closesAt: new Date(Date.now() - 5 * 3600e3), status: "closed" });
    const r = await api(`/api/attendance/subject-rates?subject=${subjectId}`, { token: doctorToken });
    assert.strictEqual(r.data.data.pendingNfc.length, 1);
    const { remindUnapproved } = require("../utils/nfcReminders");
    const first = await remindUnapproved();
    assert.strictEqual(first.sessions, 1);
    assert.strictEqual(first.doctors, 1);
    const second = await remindUnapproved();
    assert.strictEqual(second.sessions, 0, "reminded only once");
    const notes = await mongoose.model("Notification").find({ recipients: String(doc._id) });
    assert.ok(notes.some(n => n.title.includes("بانتظار الاعتماد")));
  });
});
