/**
 * account-deletion.test.js
 * حذف الحساب صار طلباً يراجعه العميد/المسؤول بدل حذف فوري من زر واحد،
 * مع تنفيذ تلقائي بعد المهلة (اشتراط App Store 5.1.1v).
 */
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { resetDB, startServer, stopServer, seedUser } = require("./test-helper");

let baseUrl;
let deanToken, deanId, studentToken, studentId, otherToken, otherId;

async function apiCall(path, options = {}) {
  const headers = { ...options.headers };
  if (options.token) headers["Authorization"] = `Bearer ${options.token}`;
  let body = options.body;
  if (body) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const response = await fetch(`${baseUrl}${path}`, { method: options.method || "GET", headers, body });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: response.status, data: json };
}

test.before(async () => {
  const server = await startServer();
  baseUrl = `http://localhost:${server.port}`;
  resetDB();
  const dean = await seedUser("Dean Del", "dean.del@college.edu", "password123", "dean");
  deanToken = dean.token; deanId = String(dean.user._id);
  const st = await seedUser("Student Del", "student.del@college.edu", "123456", "student");
  studentToken = st.token; studentId = String(st.user._id);
  const ot = await seedUser("Other Del", "other.del@college.edu", "123456", "student");
  otherToken = ot.token; otherId = String(ot.user._id);
});
test.after(async () => { await stopServer(); });

test.describe("Account deletion request", () => {
  test("requesting deletion does not delete the account", async () => {
    const r = await apiCall("/api/users/request-deletion", { method: "POST", token: studentToken, body: { reason: "تخرجت" } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.data.request.pending, true);
    assert.ok(r.data.data.request.dueAt);
    const me = await apiCall("/api/users/me", { token: studentToken });
    assert.strictEqual(me.status, 200, "account still works while pending");
    const u = await mongoose.model("User").findById(studentId);
    assert.strictEqual(u.name, "Student Del");
    assert.strictEqual(u.deletedAt, null);
  });

  test("the user sees their pending request", async () => {
    const r = await apiCall("/api/users/deletion-request", { token: studentToken });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.data.request.pending, true);
    assert.strictEqual(r.data.data.request.graceDays, 30);
  });

  test("students cannot list or approve requests", async () => {
    assert.strictEqual((await apiCall("/api/users/deletion-requests", { token: otherToken })).status, 403);
    assert.strictEqual((await apiCall(`/api/users/deletion-requests/${studentId}/approve`, { method: "POST", token: otherToken })).status, 403);
  });

  test("the dean sees the request with its reason", async () => {
    const r = await apiCall("/api/users/deletion-requests", { token: deanToken });
    assert.strictEqual(r.status, 200);
    const item = r.data.data.requests.find(x => String(x._id) === studentId);
    assert.ok(item);
    assert.strictEqual(item.reason, "تخرجت");
  });

  test("rejecting needs a reason, keeps the account and notifies the student", async () => {
    const none = await apiCall(`/api/users/deletion-requests/${studentId}/reject`, { method: "POST", token: deanToken, body: {} });
    assert.strictEqual(none.status, 400);
    const r = await apiCall(`/api/users/deletion-requests/${studentId}/reject`, { method: "POST", token: deanToken, body: { reason: "عليك رسوم غير مسددة" } });
    assert.strictEqual(r.status, 200);
    const st = await apiCall("/api/users/deletion-request", { token: studentToken });
    assert.strictEqual(st.data.data.request.pending, false);
    assert.strictEqual(st.data.data.request.lastRejection.reason, "عليك رسوم غير مسددة");
    const notes = await mongoose.model("Notification").find({ recipients: studentId });
    assert.ok(notes.some(n => n.message.includes("عليك رسوم غير مسددة")));
  });

  test("the user can cancel their own request", async () => {
    await apiCall("/api/users/request-deletion", { method: "POST", token: studentToken, body: {} });
    const c = await apiCall("/api/users/cancel-deletion", { method: "POST", token: studentToken });
    assert.strictEqual(c.status, 200);
    assert.strictEqual(c.data.data.request.pending, false);
  });

  test("approval anonymizes the account", async () => {
    await apiCall("/api/users/request-deletion", { method: "POST", token: studentToken, body: {} });
    const r = await apiCall(`/api/users/deletion-requests/${studentId}/approve`, { method: "POST", token: deanToken });
    assert.strictEqual(r.status, 200);
    const list = await mongoose.model("User").find({ _id: studentId });
    assert.strictEqual(list.length, 0, "deleted users drop out of queries");
    const me = await apiCall("/api/users/me", { token: studentToken });
    assert.notStrictEqual(me.status, 200);
  });

  test("approve without a pending request is 404", async () => {
    const r = await apiCall(`/api/users/deletion-requests/${otherId}/approve`, { method: "POST", token: deanToken });
    assert.strictEqual(r.status, 404);
  });

  test("a request older than the grace period is executed automatically", async () => {
    const ad = require("../utils/accountDeletion");
    await apiCall("/api/users/request-deletion", { method: "POST", token: otherToken, body: {} });
    assert.strictEqual(await ad.sweepExpired(), 0, "not yet due");
    assert.strictEqual(await ad.sweepExpired(Date.now() + 31 * 864e5), 1);
    const list = await mongoose.model("User").find({ _id: otherId });
    assert.strictEqual(list.length, 0);
  });

  test("the dean cannot approve their own request", async () => {
    await apiCall("/api/users/request-deletion", { method: "POST", token: deanToken, body: {} });
    const r = await apiCall(`/api/users/deletion-requests/${deanId}/approve`, { method: "POST", token: deanToken });
    assert.strictEqual(r.status, 400);
  });
});
