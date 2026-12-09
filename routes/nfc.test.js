/**
 * nfc.test.js — الحضور ببطاقة الجامعة (تجريبي).
 * التوقيع والتلاعب، حالات البطاقة، عدم التكرار، الجلسة المغلقة، المزامنة دون
 * اتصال، QR الدوّار، الصلاحيات لكل دور، الاعتماد والدمج في Attendance دون
 * تحويل حاضر إلى غائب، والمفتاح المطفأ يرد 404 دون المساس بالمسارات القائمة.
 */
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { resetDB, startServer, stopServer, seedUser, getStore } = require("./test-helper");
const nfc = require("../utils/nfc");

process.env.NFC_ATTENDANCE_ENABLED = "true";

let baseUrl;
const batchA = "6688f444e444444444444441";
const batchB = "6688f444e444444444444442";
const subjectId = "6688f555e555555555555551";
const U = {}; // tokens & ids

async function api(path, options = {}) {
  const headers = { ...options.headers };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body = options.body;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const r = await fetch(`${baseUrl}${path}`, { method: options.method || "GET", headers, body });
  const text = await r.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* CSV */ }
  return { status: r.status, data, text };
}
const post = (path, token, body) => api(path, { method: "POST", token, body: body || {} });

const UID = { s1: "04A1B2C3", s2: "04A1B2C3D4E5F6", s3: "0BADBEEF", s4: "11223344", s5: "55667788", s7: "99AABBCC" };

test.before(async () => {
  const server = await startServer();
  baseUrl = `http://localhost:${server.port}`;
});
test.after(async () => { await stopServer(); });

/* ─────────────────── وحدات: التوقيع والمعرّفات والرموز ─────────────────── */
test.describe("NFC utils", () => {
  test("normalizeUid accepts 4/7/10-byte UIDs in any separator format", () => {
    assert.strictEqual(nfc.normalizeUid("04:a1:b2:c3"), "04A1B2C3");
    assert.strictEqual(nfc.normalizeUid("04 A1 B2 C3 D4 E5 F6"), "04A1B2C3D4E5F6");
    assert.strictEqual(nfc.normalizeUid("04-a1"), null);
    assert.strictEqual(nfc.normalizeUid("ZZ112233"), null);
    assert.strictEqual(nfc.normalizeUid(""), null);
  });

  test("card token verifies, and tampering with uid or signature fails", () => {
    const t = nfc.signCardToken("04a1b2c3");
    assert.deepStrictEqual(nfc.verifyCardToken(t), { uid: "04A1B2C3", keyId: t.split(".")[1] });
    const parts = t.split(".");
    assert.strictEqual(nfc.verifyCardToken([parts[0], parts[1], "04A1B2C4", parts[3]].join(".")), null);
    const sig = parts[3];
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    assert.strictEqual(nfc.verifyCardToken([parts[0], parts[1], parts[2], flipped].join(".")), null);
    assert.strictEqual(nfc.verifyCardToken("garbage"), null);
  });

  test("key rotation: old tokens stay valid while the old key is listed, then stop", () => {
    const saved = process.env.NFC_SIGNING_KEYS;
    try {
      process.env.NFC_SIGNING_KEYS = "k1:aaaaaaaaaaaaaaaaaaaaaaaa";
      const old = nfc.signCardToken("04A1B2C3");
      process.env.NFC_SIGNING_KEYS = "k2:bbbbbbbbbbbbbbbbbbbbbbbb,k1:aaaaaaaaaaaaaaaaaaaaaaaa";
      assert.ok(nfc.verifyCardToken(old), "old token accepted during rotation");
      assert.ok(nfc.signCardToken("04A1B2C3").startsWith("NC1.k2."), "new tokens use the current key");
      process.env.NFC_SIGNING_KEYS = "k2:bbbbbbbbbbbbbbbbbbbbbbbb";
      assert.strictEqual(nfc.verifyCardToken(old), null, "retired key no longer verifies");
    } finally {
      if (saved === undefined) delete process.env.NFC_SIGNING_KEYS; else process.env.NFC_SIGNING_KEYS = saved;
    }
  });

  test("rotating session code and pin expire after ~30 seconds", () => {
    const id = "6688f666e666666666666666";
    const now = Date.now();
    const code = nfc.sessionCode(id, nfc.currentSlot(now));
    assert.strictEqual(nfc.verifySessionCode(code, now), id);
    assert.strictEqual(nfc.verifySessionCode(code, now + nfc.SLOT_MS), id, "previous slot still accepted");
    assert.strictEqual(nfc.verifySessionCode(code, now + 3 * nfc.SLOT_MS), null, "older code rejected");
    assert.strictEqual(nfc.verifySessionCode(code.slice(0, -1) + (code.endsWith("A") ? "B" : "A"), now), null);
    const pin = nfc.sessionPin(id, nfc.currentSlot(now));
    assert.match(pin, /^\d{6}$/);
    assert.ok(nfc.pinMatches(id, pin, now));
    assert.ok(!nfc.pinMatches(id, pin, now + 3 * nfc.SLOT_MS));
  });
});

/* ─────────────────── التكامل ─────────────────── */
test("NFC: seeding", async () => {
  resetDB();
  const Batch = mongoose.model("Batch");
  await Batch.create({ _id: batchA, name: "دفعة أ", code: "NFCA", status: "active" });
  await Batch.create({ _id: batchB, name: "دفعة ب", code: "NFCB", status: "active" });
  const dean = await seedUser("Dean N", "dean.nfc@college.edu", "password123", "dean");
  const doc1 = await seedUser("Doctor One", "doc1.nfc@college.edu", "password123", "doctor", { batches: [batchA] });
  const doc2 = await seedUser("Doctor Two", "doc2.nfc@college.edu", "password123", "doctor", { batches: [batchA] });
  U.dean = dean.token; U.doc1 = doc1.token; U.doc2 = doc2.token; U.doc1Id = String(doc1.user._id);
  for (const [k, batch] of [["s1", batchA], ["s2", batchA], ["s3", batchB], ["s4", batchA], ["s5", batchA], ["s6", batchA], ["s7", batchA]]) {
    const s = await seedUser(`Student ${k}`, `${k}.nfc@college.edu`, "123456", "student", { batch });
    U[k] = s.token; U[k + "Id"] = String(s.user._id);
  }
  await mongoose.model("Subject").create({ _id: subjectId, name: "شبكات", level: "1", doctor: doc1.user._id, batches: [batchA] });
});

test.describe("University ID (optional)", () => {
  test("dean sets, rejects duplicates, and clears a student's university ID", async () => {
    let r = await api(`/api/users/${U.s2Id}`, { method: "PUT", token: U.dean, body: { studentId: "2024-cs-002" } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.user.studentId, "2024-CS-002");
    r = await api(`/api/users/${U.s1Id}`, { method: "PUT", token: U.dean, body: { studentId: "2024-CS-002" } });
    assert.strictEqual(r.status, 400);
    r = await api(`/api/users/${U.s1Id}`, { method: "PUT", token: U.dean, body: { studentId: "bad id!" } });
    assert.strictEqual(r.status, 400);
    r = await api(`/api/users/${U.s1Id}`, { method: "PUT", token: U.dean, body: { studentId: "2024-CS-001" } });
    assert.strictEqual(r.status, 200);
    r = await api(`/api/users/${U.s1Id}`, { method: "PUT", token: U.dean, body: { studentId: "" } });
    assert.strictEqual(r.status, 200);
    assert.ok(!r.data.user.studentId);
  });
});

test.describe("Cards administration", () => {
  test("only dean/admin can issue cards", async () => {
    const r = await post("/api/nfc/cards/issue", U.doc1, { uid: UID.s1, email: "s1.nfc@college.edu" });
    assert.strictEqual(r.status, 403);
  });

  test("issue by email, by university ID, and via CSV import (dry run first)", async () => {
    let r = await post("/api/nfc/cards/issue", U.dean, { uid: "04:a1:b2:c3", email: "s1.nfc@college.edu" });
    assert.strictEqual(r.status, 201, r.text);
    r = await post("/api/nfc/cards/issue", U.dean, { uid: UID.s2, studentId: "2024-cs-002", cardType: "ntag" });
    assert.strictEqual(r.status, 201, r.text);

    const rows = [
      { uid: UID.s3, email: "s3.nfc@college.edu" },
      { uid: UID.s4, email: "s4.nfc@college.edu", studentId: "2024-CS-004" },
      { uid: UID.s5, email: "s5.nfc@college.edu", expiresAt: "2020-01-01" },
      { uid: UID.s7, email: "s7.nfc@college.edu" },
      { uid: UID.s1, email: "s6.nfc@college.edu" },        // بطاقة مستخدمة
      { uid: "XYZ", email: "s6.nfc@college.edu" },           // معرّف تالف
      { uid: "DEADBEEF", email: "nobody@college.edu" }        // طالب غير موجود
    ];
    r = await post("/api/nfc/cards/import", U.dean, { rows });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.data.dryRun, true);
    assert.strictEqual(r.data.data.ok, 4);
    assert.strictEqual(getStore("NfcCard").length, 2, "dry run saves nothing");

    r = await post("/api/nfc/cards/import", U.dean, { rows, dryRun: false });
    assert.strictEqual(r.data.data.ok, 4);
    assert.strictEqual(r.data.data.failed, 3);
    assert.strictEqual(getStore("NfcCard").length, 6);
    const s4 = getStore("User").find(u => String(u._id) === U.s4Id);
    assert.strictEqual(s4.studentId, "2024-CS-004", "import fills a missing university ID");
  });

  test("card list carries student name, university ID and batch name", async () => {
    const r = await api("/api/nfc/cards?q=2024-CS-004", { token: U.dean });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.data.length, 1);
    const c = r.data.data[0];
    assert.strictEqual(c.user.name, "Student s4");
    assert.strictEqual(c.user.studentId, "2024-CS-004");
    assert.strictEqual(c.user.batch, "دفعة أ");
    const subj = await api("/api/nfc/subjects", { token: U.doc1 });
    assert.deepStrictEqual(subj.data.data.map(x => x.batches), [["دفعة أ"]]);
  });

  test("a student with an active card cannot get a second one; suspend works and is audited", async () => {
    let r = await post("/api/nfc/cards/issue", U.dean, { uid: "A1A2A3A4", email: "s1.nfc@college.edu" });
    assert.strictEqual(r.status, 400);
    const card = getStore("NfcCard").find(c => c.uid === UID.s4);
    r = await post(`/api/nfc/cards/${card._id}/status`, U.dean, { status: "suspended", reason: "اختبار" });
    assert.strictEqual(r.status, 200);
    assert.ok(getStore("NfcAudit").some(a => a.action === "card.status" && a.entityId === String(card._id)));
  });
});

test.describe("Sessions, taps and approval", () => {
  let sessionId;

  test("ownership: another doctor and a student cannot open a session for the subject", async () => {
    let r = await post("/api/nfc/sessions", U.doc2, { subject_id: subjectId });
    assert.strictEqual(r.status, 403);
    r = await post("/api/nfc/sessions", U.s1, { subject_id: subjectId });
    assert.strictEqual(r.status, 403);
  });

  test("owner doctor opens one session; a second open session is refused", async () => {
    let r = await post("/api/nfc/sessions", U.doc1, { subject_id: subjectId, duration_minutes: 15 });
    assert.strictEqual(r.status, 201, r.text);
    sessionId = r.data.data.session._id;
    assert.strictEqual(r.data.data.counts.enrolled, 6, "batch A students only (s3 is in batch B)");
    r = await post("/api/nfc/sessions", U.doc1, { subject_id: subjectId });
    assert.strictEqual(r.status, 409);
  });

  test("valid card is accepted; repeat tap is a duplicate without a second record", async () => {
    let r = await post("/api/nfc/tap", U.doc1, { session_id: sessionId, uid: "04:A1:B2:C3", client_event_id: "evt-s1-0001" });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.data.result, "accepted");
    assert.strictEqual(r.data.data.student.name, "Student s1");
    r = await post("/api/nfc/tap", U.doc1, { session_id: sessionId, uid: UID.s1, client_event_id: "evt-s1-0002" });
    assert.strictEqual(r.data.data.result, "duplicate");
    const accepted = getStore("NfcTap").filter(t => t.result === "accepted" && String(t.user) === U.s1Id);
    assert.strictEqual(accepted.length, 1);
  });

  test("same client_event_id replays the stored result", async () => {
    const r = await post("/api/nfc/tap", U.doc1, { session_id: sessionId, uid: UID.s1, client_event_id: "evt-s1-0001" });
    assert.strictEqual(r.data.data.result, "accepted");
    assert.strictEqual(r.data.data.replayed, true);
  });

  test("rejections carry explicit reason codes", async () => {
    const cases = [
      [{ uid: "DEADBEEF" }, "unknown_card"],
      [{ uid: UID.s3 }, "not_enrolled"],
      [{ uid: UID.s4 }, "suspended"],
      [{ uid: UID.s5 }, "expired"],
      [{ uid: "12" }, "bad_uid"],
      [{ token: "NC1.k0.04A1B2C3D4E5F6.AAAAAAAAAAAAAAAAAAAAAA" }, "invalid_signature"]
    ];
    for (const [body, reason] of cases) {
      const r = await post("/api/nfc/tap", U.doc1, { session_id: sessionId, ...body });
      assert.strictEqual(r.data.data.result, "rejected", JSON.stringify(body));
      assert.strictEqual(r.data.data.reason, reason);
    }
    const unknown = getStore("NfcTap").find(t => t.reason === "unknown_card");
    assert.strictEqual(unknown.uidSuffix, "BEEF", "unknown cards keep only the last 4 digits");
  });

  test("a valid signed token (NTAG NDEF record) is accepted", async () => {
    const r = await post("/api/nfc/tap", U.doc1, { session_id: sessionId, token: nfc.signCardToken(UID.s2) });
    assert.strictEqual(r.data.data.result, "accepted");
  });

  test("other doctor cannot tap into or view the session; student cannot view it", async () => {
    let r = await post("/api/nfc/tap", U.doc2, { session_id: sessionId, uid: UID.s7 });
    assert.strictEqual(r.status, 403);
    r = await api(`/api/nfc/sessions/${sessionId}`, { token: U.doc2 });
    assert.strictEqual(r.status, 403);
    r = await api(`/api/nfc/sessions/${sessionId}`, { token: U.s1 });
    assert.strictEqual(r.status, 403);
  });

  test("QR check-in: rotating code and 6-digit pin; non-enrolled student rejected", async () => {
    let r = await api(`/api/nfc/sessions/${sessionId}/qr`, { token: U.doc1 });
    assert.strictEqual(r.status, 200);
    const { code, pin } = r.data.data;
    r = await api(`/api/nfc/sessions/${sessionId}/qr`, { token: U.s1 });
    assert.strictEqual(r.status, 403, "students cannot fetch the code");

    r = await post("/api/nfc/checkin", U.s6, { code });
    assert.strictEqual(r.data.data.result, "accepted");
    assert.ok(r.data.data.flags.includes("qr"));
    r = await post("/api/nfc/checkin", U.s6, { pin });
    assert.strictEqual(r.data.data.result, "duplicate");
    r = await post("/api/nfc/checkin", U.s3, { code });
    assert.strictEqual(r.data.data.reason, "not_enrolled");
    r = await post("/api/nfc/checkin", U.s7, { pin: "000000" === pin ? "111111" : "000000" });
    assert.strictEqual(r.status, 400);
    r = await post("/api/nfc/checkin", U.doc1, { code });
    assert.strictEqual(r.status, 403);
  });

  test("manual correction is audited and limited to enrolled students", async () => {
    let r = await post(`/api/nfc/sessions/${sessionId}/manual`, U.doc1, { user_id: U.s3Id, status: "present" });
    assert.strictEqual(r.status, 400);
    r = await post(`/api/nfc/sessions/${sessionId}/manual`, U.doc1, { user_id: U.s6Id, status: "absent", note: "خرج مبكراً" });
    assert.strictEqual(r.status, 200);
    const row = r.data.data.roster.find(x => x._id === U.s6Id);
    assert.strictEqual(row.status, "absent");
    assert.strictEqual(row.source, "manual");
    assert.ok(getStore("NfcAudit").some(a => a.action === "session.manual"));
  });

  test("photo mismatch flags the tap, marks the student absent, and is audited", async () => {
    let r = await post(`/api/nfc/sessions/${sessionId}/photo-mismatch`, U.doc2, { user_id: U.s2Id });
    assert.strictEqual(r.status, 403, "only the session's doctor");
    r = await post(`/api/nfc/sessions/${sessionId}/photo-mismatch`, U.doc1, { user_id: U.s4Id });
    assert.strictEqual(r.status, 404, "no accepted tap to flag");
    r = await post(`/api/nfc/sessions/${sessionId}/photo-mismatch`, U.doc1, { user_id: U.s2Id, note: "شخص آخر" });
    assert.strictEqual(r.status, 200, r.text);
    const row = r.data.data.roster.find(x => x._id === U.s2Id);
    assert.strictEqual(row.status, "absent");
    const tap = getStore("NfcTap").find(t => t.result === "accepted" && String(t.user) === U.s2Id);
    assert.ok(tap.flags.includes("photo_mismatch"), "the original tap stays, flagged");
    assert.ok(getStore("NfcAudit").some(a => a.action === "session.photo_mismatch"));
  });

  test("closed session rejects live taps; offline sync inside the window is accepted and idempotent", async () => {
    const tappedAt = new Date().toISOString();
    let r = await post(`/api/nfc/sessions/${sessionId}/close`, U.doc1);
    assert.strictEqual(r.status, 200);
    r = await post("/api/nfc/tap", U.doc1, { session_id: sessionId, uid: UID.s7 });
    assert.strictEqual(r.data.data.reason, "session_closed");

    const items = [
      { session_id: sessionId, uid: UID.s7, client_event_id: "off-0001", client_tapped_at: tappedAt },
      { session_id: sessionId, uid: UID.s1, client_event_id: "off-0002", client_tapped_at: tappedAt },
      { session_id: sessionId, uid: "CAFEBABE", client_event_id: "off-0003", client_tapped_at: tappedAt },
      { session_id: sessionId, uid: UID.s7, client_event_id: "off-0004", client_tapped_at: "2001-01-01T00:00:00Z" },
      { session_id: sessionId, uid: UID.s7 } // بلا معرّف عملية
    ];
    r = await post("/api/nfc/tap/batch", U.doc1, { items });
    assert.strictEqual(r.status, 200, r.text);
    const res1 = r.data.data.results.map(x => x.result + ":" + (x.reason || ""));
    assert.deepStrictEqual(res1, ["accepted:", "duplicate:duplicate", "rejected:unknown_card", "rejected:session_closed", "rejected:bad_request"]);

    r = await post("/api/nfc/tap/batch", U.doc1, { items: items.slice(0, 3) });
    assert.ok(r.data.data.results.every(x => x.replayed), "repeated batch replays");
    assert.strictEqual(getStore("NfcTap").filter(t => t.result === "accepted" && String(t.user) === U.s7Id).length, 1);

    r = await post("/api/nfc/tap/batch", U.doc2, { items: items.slice(0, 1) });
    assert.strictEqual(r.data.data.results[0].reason, "forbidden", "another doctor cannot sync into this session");
  });

  test("approve merges into Attendance without downgrading an existing 'present'", async () => {
    // رصد يدوي سابق لليوم نفسه: s6 حاضر (والجلسة علّمته غائباً يدوياً)
    await mongoose.model("Attendance").create({
      subject: subjectId, date: nfc.collegeDate(), recordedBy: U.doc1Id,
      students: [{ student: U.s6Id, status: "present" }]
    });
    let r = await post(`/api/nfc/sessions/${sessionId}/approve`, U.doc2);
    assert.strictEqual(r.status, 403);
    r = await post(`/api/nfc/sessions/${sessionId}/approve`, U.doc1);
    assert.strictEqual(r.status, 200, r.text);
    const att = getStore("Attendance").filter(a => String(a.subject) === subjectId);
    assert.strictEqual(att.length, 1, "one record per subject/day");
    const st = new Map(att[0].students.map(s => [String(s.student), s.status]));
    assert.strictEqual(st.get(U.s1Id), "present");
    assert.strictEqual(st.get(U.s2Id), "absent", "photo mismatch overrides the card tap");
    assert.strictEqual(st.get(U.s7Id), "present", "offline-synced tap counts");
    assert.strictEqual(st.get(U.s6Id), "present", "never downgraded");
    assert.strictEqual(st.get(U.s4Id), "absent");
    assert.ok(!st.has(U.s3Id), "other batch not added");

    r = await post(`/api/nfc/sessions/${sessionId}/approve`, U.doc1);
    assert.strictEqual(r.status, 409);
    r = await post("/api/nfc/tap/batch", U.doc1, { items: [{ session_id: sessionId, uid: UID.s5, client_event_id: "off-0099", client_tapped_at: new Date().toISOString() }] });
    assert.strictEqual(r.data.data.results[0].reason, "session_closed", "approved sessions are frozen");
  });

  test("the approved attendance shows in the student's existing history", async () => {
    const r = await api("/api/attendance/history", { token: U.s7 });
    assert.strictEqual(r.status, 200);
    assert.ok(JSON.stringify(r.data).includes(subjectId));
  });

  test("trial metrics: dean only, with latency, offline sync and mismatches", async () => {
    assert.strictEqual((await api("/api/nfc/metrics", { token: U.doc1 })).status, 403);
    const r = await api("/api/nfc/metrics?days=7&manual_sec=8", { token: U.dean });
    assert.strictEqual(r.status, 200, r.text);
    const L = r.data.data.lecture;
    assert.ok(L.taps > 0);
    assert.ok(L.latency.samples >= 1, "live taps record server latency");
    assert.ok(L.latency.median < 1000);
    assert.ok(L.offlineSync.total >= 4);
    assert.ok(L.offlineSync.ok >= 2);
    assert.strictEqual(L.flags.photoMismatch, 1);
    assert.ok(L.rejectReasons.unknown_card >= 1);
    assert.strictEqual(L.timeSaved.assumptionManualSecondsPerStudent, 8);
    assert.ok(L.sessions.approved >= 1);
  });

  test("CSV export has a BOM and the roster", async () => {
    const r = await fetch(`${baseUrl}/api/nfc/sessions/${sessionId}/export`, { headers: { Authorization: `Bearer ${U.doc1}` } });
    assert.strictEqual(r.status, 200);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], "UTF-8 BOM so Excel shows Arabic");
    assert.ok(bytes.toString("utf8").includes("Student s1"));
  });
});

test.describe("Student card", () => {
  test("student sees own card status and can report it lost", async () => {
    let r = await api("/api/nfc/me/card", { token: U.s4 });
    assert.strictEqual(r.data.data.card.status, "suspended");
    assert.strictEqual(r.data.data.card.uidSuffix, "3344");
    assert.ok(!("uid" in r.data.data.card), "full uid not exposed");
    r = await post("/api/nfc/me/card/report-lost", U.s1);
    assert.strictEqual(r.status, 200);
    r = await api("/api/nfc/me/card", { token: U.s1 });
    assert.strictEqual(r.data.data.card.status, "lost");
  });

  test("replace issues a new active card and keeps the old one as lost", async () => {
    const old = getStore("NfcCard").find(c => c.uid === UID.s1);
    const r = await post(`/api/nfc/cards/${old._id}/replace`, U.dean, { uid: "0A0B0C0D" });
    assert.strictEqual(r.status, 201, r.text);
    const me = await api("/api/nfc/me/card", { token: U.s1 });
    assert.strictEqual(me.data.data.card.status, "active");
    assert.strictEqual(me.data.data.card.uidSuffix, "0C0D");
  });
});

test.describe("Feature flag OFF", () => {
  test("every NFC route returns 404 and existing routes are untouched", async () => {
    process.env.NFC_ATTENDANCE_ENABLED = "false";
    try {
      for (const [method, path, token] of [
        ["GET", "/api/nfc/status", U.dean],
        ["POST", "/api/nfc/tap", U.doc1],
        ["POST", "/api/nfc/sessions", U.doc1],
        ["GET", "/api/nfc/cards", U.dean],
        ["POST", "/api/nfc/checkin", U.s1]
      ]) {
        const r = await api(path, { method, token, body: method === "POST" ? {} : undefined });
        assert.strictEqual(r.status, 404, `${method} ${path}`);
      }
      const r = await api("/api/attendance/history", { token: U.s1 });
      assert.strictEqual(r.status, 200);
    } finally {
      process.env.NFC_ATTENDANCE_ENABLED = "true";
    }
  });
});
