/**
 * nfc-gate.test.js — البوابة والقارئات الثابتة (المرحلة الثانية، تجريبية).
 * مفتاح القارئ (يظهر مرة واحدة، يُخزَّن هاشه، التدوير يبطل القديم)، قرار
 * السماح والرفض لكل حالة بطاقة، الأدوار وساعات العمل، قائمة السماح دون اتصال
 * و etag، رفع الأحداث دون اتصال دون تكرار، وضع الهاتف كبوابة، الصلاحيات،
 * والمفتاح المطفأ يرد 404.
 */
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const crypto = require("crypto");
const fs = require("fs");
const { resetDB, startServer, stopServer, seedUser, getStore } = require("./test-helper");
const gate = require("../utils/nfcGate");

process.env.NFC_ATTENDANCE_ENABLED = "true";
process.env.NFC_PHOTO_DIR = require("path").join(require("os").tmpdir(), "nfc-photo-test-" + process.pid);

let baseUrl;
const batchA = "6688f444e444444444444451";
const U = {};
const UID = { s1: "04A1B2C3", s2: "0BADBEEF", lost: "11223344", exp: "55667788", doc: "99AABBCC" };

async function api(path, { method = "GET", token, body, readerKey } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (readerKey) headers["X-Reader-Key"] = readerKey;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(`${baseUrl}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, data, text };
}
const post = (path, token, body) => api(path, { method: "POST", token, body: body || {} });
const check = (key, body) => api("/api/nfc/gate/check", { method: "POST", readerKey: key, body });
const settle = () => new Promise(r => setTimeout(r, 30)); // الحدث يُكتب بعد الرد

/** نافذة ساعات لا تشمل الوقت الحالي بتوقيت الكلية */
function closedHours() {
  const h = parseInt(gate.localClock().hhmm.slice(0, 2), 10);
  const pad = (n) => String((n + 24) % 24).padStart(2, "0") + ":00";
  return { from: pad(h + 2), to: pad(h + 3), days: [] };
}

test.before(async () => {
  const server = await startServer();
  baseUrl = `http://localhost:${server.port}`;
  resetDB();
  await mongoose.model("Batch").create({ _id: batchA, name: "دفعة البوابة", code: "GATE", status: "active" });
  const dean = await seedUser("Dean G", "dean.gate@college.edu", "password123", "dean");
  const doc = await seedUser("Doctor G", "doc.gate@college.edu", "password123", "doctor", { batches: [batchA] });
  U.dean = dean.token; U.doc = doc.token; U.docId = String(doc.user._id);
  for (const k of ["s1", "s2", "lost", "exp"]) {
    const s = await seedUser(`Student ${k}`, `${k}.gate@college.edu`, "123456", "student", { batch: batchA });
    U[k] = s.token; U[k + "Id"] = String(s.user._id);
  }
  const NfcCard = mongoose.model("NfcCard");
  await NfcCard.create({ uid: UID.s1, user: U.s1Id, status: "active" });
  await NfcCard.create({ uid: UID.s2, user: U.s2Id, status: "active" });
  await NfcCard.create({ uid: UID.lost, user: U.lostId, status: "lost" });
  await NfcCard.create({ uid: UID.exp, user: U.expId, status: "active", expiresAt: new Date("2020-01-01") });
  await NfcCard.create({ uid: UID.doc, user: U.docId, status: "active" }); // بطاقة لحساب دكتور (لاختبار الأدوار)
});
test.after(async () => { await stopServer(); });

test.describe("NFC gate utils", () => {
  test("reader key round-trips and only the hash is comparable", () => {
    const secret = gate.newReaderSecret();
    const id = "6688f444e444444444444499";
    const parsed = gate.parseReaderKey(gate.buildReaderKey(id, secret));
    assert.deepStrictEqual(parsed, { readerId: id, secret });
    const { keyHash } = gate.readerKeyFields(secret);
    assert.ok(gate.secretMatches(secret, keyHash));
    assert.ok(!gate.secretMatches(secret.slice(0, -1) + (secret.endsWith("A") ? "B" : "A"), keyHash));
    assert.strictEqual(gate.parseReaderKey("NR1.bad.key"), null);
    assert.strictEqual(gate.parseReaderKey(""), null);
  });

  test("hours: day filter, normal and overnight windows", () => {
    const d = new Date("2026-12-06T10:30:00Z"); // الأحد 12:30 بتوقيت الخرطوم (UTC+2)
    process.env.CRON_TZ = "Africa/Khartoum";
    assert.ok(gate.withinHours(null, d));
    assert.ok(gate.withinHours({ from: "07:00", to: "18:00", days: [] }, d));
    assert.ok(!gate.withinHours({ from: "13:00", to: "18:00", days: [] }, d));
    assert.ok(!gate.withinHours({ from: null, to: null, days: [5, 6] }, d));
    assert.ok(gate.withinHours({ from: "22:00", to: "13:00", days: [] }, d), "overnight window");
    assert.ok(!gate.validHours({ from: "7:00", to: "18:00" }));
    assert.ok(!gate.validHours({ from: "07:00", to: null }));
  });
});

test.describe("Readers administration", () => {
  test("only dean/admin manage readers", async () => {
    const r = await post("/api/nfc/readers", U.doc, { name: "باب" });
    assert.strictEqual(r.status, 403);
    const s = await post("/api/nfc/readers", U.s1, { name: "باب" });
    assert.strictEqual(s.status, 403);
  });

  test("create returns the key once and stores only its hash", async () => {
    const r = await post("/api/nfc/readers", U.dean, { name: "البوابة الرئيسية", location: "المدخل الشمالي", direction: "both" });
    assert.strictEqual(r.status, 201, r.text);
    U.key = r.data.data.key;
    U.readerId = r.data.data.reader._id;
    assert.match(U.key, /^NR1\.[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/);
    const stored = getStore("NfcReader").find(x => String(x._id) === U.readerId);
    assert.ok(stored.keyHash && !JSON.stringify(stored).includes(U.key.split(".")[2]), "secret never stored in clear");
    const list = await api("/api/nfc/readers", { token: U.dean });
    assert.strictEqual(list.data.data.length, 1);
    assert.ok(!("keyHash" in list.data.data[0]) && !("salt" in list.data.data[0]));
    const bad = await post("/api/nfc/readers", U.dean, { name: "" });
    assert.strictEqual(bad.status, 400);
  });

  test("device endpoints reject missing or wrong keys", async () => {
    assert.strictEqual((await check(undefined, { uid: UID.s1 })).status, 401);
    const wrong = U.key.slice(0, -2) + (U.key.endsWith("AA") ? "BB" : "AA");
    assert.strictEqual((await check(wrong, { uid: UID.s1 })).status, 401);
  });
});

test.describe("Gate decisions", () => {
  test("active card is allowed with a first-name greeting and the event is logged", async () => {
    const r = await check(U.key, { uid: "04:a1:b2:c3", direction: "in" });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.decision, "allow");
    assert.strictEqual(r.data.open, true);
    assert.strictEqual(r.data.led, "green");
    assert.strictEqual(r.data.message, "أهلاً Student");
    await settle();
    const ev = getStore("NfcGateEvent");
    assert.strictEqual(ev.length, 1);
    assert.strictEqual(ev[0].decision, "allow");
    assert.strictEqual(ev[0].uid, null, "full UID kept only for unknown cards");
    assert.strictEqual(ev[0].uidSuffix, "B2C3");
  });

  test("unknown, lost, expired and malformed cards are denied with reasons; lost raises an alert", async () => {
    const cases = [["DEADBEEF", "unknown_card"], [UID.lost, "lost"], [UID.exp, "expired"], ["xyz", "bad_uid"]];
    for (const [uid, reason] of cases) {
      const r = await check(U.key, { uid });
      assert.strictEqual(r.data.decision, "deny", uid);
      assert.strictEqual(r.data.reason, reason, uid);
      assert.strictEqual(r.data.led, "red");
    }
    await settle();
    const ev = getStore("NfcGateEvent");
    const unknown = ev.find(e => e.reason === "unknown_card");
    assert.strictEqual(unknown.uid, "DEADBEEF", "unknown card keeps UID so the dean can register it");
    assert.ok(ev.find(e => e.reason === "lost").flags.includes("alert"));
  });

  test("roles and hours restrict the reader; a disabled reader denies everything", async () => {
    let r = await check(U.key, { uid: UID.doc });
    assert.strictEqual(r.data.reason, "role_not_allowed", "default roles are student + leader");

    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { allowedRoles: ["student", "doctor"] } });
    r = await check(U.key, { uid: UID.doc });
    assert.strictEqual(r.data.decision, "allow");
    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { allowedRoles: ["student", "leader"] } });

    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { hours: closedHours() } });
    r = await check(U.key, { uid: UID.s1 });
    assert.strictEqual(r.data.reason, "outside_hours");
    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { hours: null } });

    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { active: false } });
    r = await check(U.key, { uid: UID.s1 });
    assert.strictEqual(r.data.reason, "reader_disabled");
    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { active: true } });
  });

  test("suspending a card from the admin takes effect at the gate immediately (cache cleared)", async () => {
    let r = await check(U.key, { uid: UID.s2 });
    assert.strictEqual(r.data.decision, "allow");
    const card = getStore("NfcCard").find(c => c.uid === UID.s2);
    const s = await post(`/api/nfc/cards/${card._id}/status`, U.dean, { status: "suspended" });
    assert.strictEqual(s.status, 200, s.text);
    r = await check(U.key, { uid: UID.s2 });
    assert.strictEqual(r.data.reason, "suspended");
    await post(`/api/nfc/cards/${card._id}/status`, U.dean, { status: "active" });
  });

  test("a one-direction reader forces its direction", async () => {
    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { direction: "out" } });
    await check(U.key, { uid: UID.s1, direction: "in" });
    await settle();
    const ev = getStore("NfcGateEvent");
    assert.strictEqual(ev[ev.length - 1].direction, "out");
    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { direction: "both" } });
  });
});

test.describe("Offline mode", () => {
  test("allowlist holds salted hashes of allowed cards only, and etag avoids resending", async () => {
    const r = await api("/api/nfc/gate/allowlist", { readerKey: U.key });
    assert.strictEqual(r.status, 200, r.text);
    const { salt, entries, etag } = r.data;
    const h = (uid) => crypto.createHmac("sha256", salt).update(uid).digest("hex").slice(0, 16);
    assert.ok(entries.includes(h(UID.s1)));
    assert.ok(entries.includes(h(UID.s2)));
    assert.ok(!entries.includes(h(UID.lost)), "lost card excluded");
    assert.ok(!entries.includes(h(UID.exp)), "expired card excluded");
    assert.ok(!entries.includes(h(UID.doc)), "doctor not in allowed roles");
    assert.ok(!JSON.stringify(r.data).includes(UID.s1), "no raw UIDs leave the server");
    const again = await api(`/api/nfc/gate/allowlist?etag=${etag}`, { readerKey: U.key });
    assert.strictEqual(again.data.unchanged, true);
  });

  test("offline events are recorded once, flagged, and mismatches marked", async () => {
    const at = Math.floor(Date.now() / 1000) - 120;
    const events = [
      { client_event_id: "ev-000001", uid: UID.s1, decision: "allow", at, direction: "in" },
      { client_event_id: "ev-000002", uid: UID.lost, decision: "allow", at },     // القارئ سمح ببطاقة مفقودة قبل تحديث قائمته
      { client_event_id: "bad id!", uid: UID.s1, decision: "allow", at },
      { client_event_id: "ev-000003", uid: UID.s1, decision: "allow", at: at + 999999 } // وقت مستقبلي
    ];
    let r = await api("/api/nfc/gate/events", { method: "POST", readerKey: U.key, body: { events } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.data.results.map(x => x.status), ["recorded", "recorded", "invalid", "recorded"]);
    r = await api("/api/nfc/gate/events", { method: "POST", readerKey: U.key, body: { events: events.slice(0, 2) } });
    assert.deepStrictEqual(r.data.results.map(x => x.status), ["duplicate", "duplicate"]);

    const off = getStore("NfcGateEvent").filter(e => e.method === "offline");
    assert.strictEqual(off.length, 3);
    const lost = off.find(e => e.reason === "lost");
    assert.strictEqual(lost.decision, "allow", "logs what actually happened at the door");
    assert.ok(lost.flags.includes("offline_mismatch"));
    assert.ok(off.some(e => e.flags.includes("bad_client_time")));
  });
});

test.describe("Kiosk, log and summary", () => {
  test("dean can run a phone as the gate; others cannot", async () => {
    let r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s1, direction: "in" });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.data.decision, "allow");
    assert.strictEqual(r.data.data.person.name, "Student s1");
    // بطاقة الشخص على شاشة البوابة: الصفة والدفعة وآخر مرور سابق
    assert.strictEqual(r.data.data.person.role, "student");
    assert.strictEqual(r.data.data.person.batch, "دفعة البوابة");
    const firstAt = Date.now();
    r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s1, direction: "out" });
    assert.ok(r.data.data.lastPass, "previous allowed pass is shown");
    assert.ok(Math.abs(new Date(r.data.data.lastPass.at).getTime() - firstAt) < 5000, "it is the latest pass, not an old one");
    assert.strictEqual(r.data.data.lastPass.sameReader, true);
    r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: "CAFEBABE" });
    assert.strictEqual(r.data.data.person, null);
    assert.strictEqual(r.data.data.lastPass, null);
    assert.strictEqual(r.data.data.uid, "CAFEBABE");
    r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.doc, { uid: UID.s1 });
    assert.strictEqual(r.status, 403);
  });

  test("photo mismatch at the gate flags the event; a stranger cannot flag it", async () => {
    let r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s1, direction: "in" });
    const eventId = r.data.data.eventId;
    assert.ok(eventId, "kiosk returns the event id");
    const other = await seedUser("Gate Other", "other.gate@college.edu", "password123", "gate");
    r = await post(`/api/nfc/gate/events/${eventId}/photo-mismatch`, other.token);
    assert.strictEqual(r.status, 404, "a gate account not assigned to this reader");
    r = await post(`/api/nfc/gate/events/${eventId}/photo-mismatch`, U.doc);
    assert.strictEqual(r.status, 403);
    r = await post(`/api/nfc/gate/events/${eventId}/photo-mismatch`, U.dean, { note: "x" });
    assert.strictEqual(r.status, 200, r.text);
    const ev = await mongoose.model("NfcGateEvent").findById(eventId).lean();
    assert.ok(ev.flags.includes("photo_mismatch") && ev.flags.includes("alert"));
    const m = await api("/api/nfc/metrics", { token: U.dean });
    assert.ok(m.data.data.gate.photoMismatch >= 1);
    assert.ok(m.data.data.gate.latency.samples >= 1);
  });

  test("gate account runs only the readers assigned to it, and sees nothing else", async () => {
    const g = await seedUser("Gate Keeper", "keeper.gate@college.edu", "password123", "gate");
    const gid = String(g.user._id);
    // غير مُسنَد بعد: لا قارئات، والفحص يرد 404 لا 403 حتى لا يكشف وجود القارئ
    let r = await api("/api/nfc/gate/my-readers", { token: g.token });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.data.length, 0);
    r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, g.token, { uid: UID.s1 });
    assert.strictEqual(r.status, 404);
    // العميد يرى البوّابين ويُسند البوّاب؛ إسناد حساب غير بوّاب مرفوض
    r = await api("/api/nfc/gate/operators", { token: U.dean });
    assert.ok(r.data.data.some(o => o._id === gid));
    r = await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { operators: [U.docId] } });
    assert.strictEqual(r.status, 400);
    r = await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { operators: [gid] } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.data.data.operators, [gid]);
    // الآن يعمل، والمعرّف الكامل للبطاقة المجهولة لا يصل للبوّاب
    r = await api("/api/nfc/gate/my-readers", { token: g.token });
    assert.strictEqual(r.data.data.length, 1);
    assert.strictEqual(r.data.data[0].keyPrefix, undefined);
    r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, g.token, { uid: UID.s1, direction: "in" });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.data.decision, "allow");
    r = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, g.token, { uid: "CAFEBABF" });
    assert.strictEqual(r.data.data.decision, "deny");
    assert.strictEqual(r.data.data.uid, null);
    // لا لوحة ولا سجل ولا إدارة قارئات
    for (const path of ["/api/nfc/readers", "/api/nfc/gate/events", "/api/nfc/gate/summary", "/api/nfc/gate/operators"]) {
      r = await api(path, { token: g.token });
      assert.strictEqual(r.status, 403, path);
    }
    r = await post(`/api/nfc/readers/${U.readerId}/rotate-key`, g.token);
    assert.strictEqual(r.status, 403);
    await api(`/api/nfc/readers/${U.readerId}`, { method: "PATCH", token: U.dean, body: { operators: [] } });
  });

  test("events list carries names and reader; summary counts inside and alerts", async () => {
    const r = await api("/api/nfc/gate/events?limit=5", { token: U.dean });
    assert.strictEqual(r.status, 200);
    assert.ok(r.data.data.length <= 5);
    const named = r.data.data.find(e => e.person);
    assert.ok(named.reader.name === "البوابة الرئيسية");
    const denied = await api("/api/nfc/gate/events?decision=deny", { token: U.dean });
    assert.ok(denied.data.data.every(e => e.decision === "deny"));

    const s = await api("/api/nfc/gate/summary", { token: U.dean });
    assert.strictEqual(s.status, 200, s.text);
    assert.ok(s.data.data.allow >= 3);
    assert.ok(s.data.data.deny >= 4);
    assert.ok(s.data.data.inside >= 1);
    assert.ok(s.data.data.alerts.some(a => a.reason === "lost"));
    assert.strictEqual(s.data.data.retentionDays, 90);
    assert.strictEqual((await api("/api/nfc/gate/summary", { token: U.s1 })).status, 403);
  });

  test("rotating the key revokes the old one", async () => {
    const r = await post(`/api/nfc/readers/${U.readerId}/rotate-key`, U.dean);
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await check(U.key, { uid: UID.s1 })).status, 401);
    U.key = r.data.data.key;
    assert.strictEqual((await check(U.key, { uid: UID.s1 })).data.decision, "allow");
  });

  test("feature flag off hides the gate endpoints", async () => {
    process.env.NFC_ATTENDANCE_ENABLED = "false";
    try {
      assert.strictEqual((await check(U.key, { uid: UID.s1 })).status, 404);
      assert.strictEqual((await api("/api/nfc/readers", { token: U.dean })).status, 404);
    } finally {
      process.env.NFC_ATTENDANCE_ENABLED = "true";
    }
  });
});

test.describe("Lecture attendance without gate entry", () => {
  test("report lists lecture taps with no gate entry that day, only when the gate operated", async () => {
    const nfc = require("../utils/nfc");
    const NfcSession = mongoose.model("NfcSession");
    const NfcTap = mongoose.model("NfcTap");
    const subject = new mongoose.Types.ObjectId();
    const today = nfc.collegeDate();
    const s = await NfcSession.create({ subject, doctor: U.docId, date: today, status: "open", closesAt: new Date(Date.now() + 3600e3) });
    // s2 دخل من البوابة اليوم؛ exp لم يدخل؛ lost سُجّل يدوياً (مستثنى)
    await NfcTap.create({ session: s._id, user: U.s2Id, method: "nfc", direction: "in", result: "accepted" });
    await NfcTap.create({ session: s._id, user: U.expId, method: "nfc", direction: "in", result: "accepted" });
    await NfcTap.create({ session: s._id, user: U.lostId, method: "manual", direction: "in", result: "accepted" });
    gate.clearEntriesCache();

    let r = await api(`/api/nfc/gate/no-entry?date=${today}`, { token: U.dean });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.data.data.operating, true);
    const ids = r.data.data.students.map(x => x._id);
    assert.ok(ids.includes(U.expId), "attended without entering");
    assert.ok(!ids.includes(U.s2Id), "entered through the gate");
    assert.ok(!ids.includes(U.lostId), "manual marks are excluded");
    assert.strictEqual(r.data.data.students.find(x => x._id === U.expId).lectures.length, 1);

    // يوم لم تعمل فيه البوابة: لا أحد يُعلَّم
    const old = await NfcSession.create({ subject, doctor: U.docId, date: "2020-01-02", status: "closed", closesAt: new Date("2020-01-02T10:00:00Z") });
    await NfcTap.create({ session: old._id, user: U.expId, method: "nfc", direction: "in", result: "accepted" });
    r = await api("/api/nfc/gate/no-entry?date=2020-01-02", { token: U.dean });
    assert.strictEqual(r.data.data.operating, false);
    assert.strictEqual(r.data.data.total, 0);

    assert.strictEqual((await api("/api/nfc/gate/no-entry?date=bad", { token: U.dean })).status, 400);
    assert.strictEqual((await api("/api/nfc/gate/no-entry", { token: U.s1 })).status, 403);
  });
});

test.describe("ID photos", () => {
  async function pngBlob(w = 300, h = 400) {
    const { Jimp } = require("jimp");
    const buf = await new Jimp({ width: w, height: h, color: 0x3366ccff }).getBuffer("image/png");
    return new Blob([buf], { type: "image/png" });
  }
  const upload = async (userId, token, blob) => {
    const fd = new FormData();
    if (blob) fd.append("photo", blob, "p.png");
    const r = await fetch(`${baseUrl}/api/nfc/photos/${userId}`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: fd });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };

  test("only dean/admin set photos; a student cannot set even their own", async () => {
    assert.strictEqual((await upload(U.s1Id, U.s1, await pngBlob())).status, 403);
    assert.strictEqual((await upload(U.s1Id, U.doc, await pngBlob())).status, 403);
    assert.strictEqual((await upload(U.s1Id, U.dean, null)).status, 400);
    const tiny = await upload(U.s1Id, U.dean, await pngBlob(40, 40));
    assert.strictEqual(tiny.status, 400, "too small to recognise a face");
    const notImg = await upload(U.s1Id, U.dean, new Blob([Buffer.from("not an image")], { type: "image/png" }));
    assert.strictEqual(notImg.status, 400);
  });

  test("the gate kiosk and the ESP reader get short-lived signed photo links", async () => {
    const up = await upload(U.s1Id, U.dean, await pngBlob());
    assert.strictEqual(up.status, 200, JSON.stringify(up.data));
    const k = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s1, direction: "in" });
    const url = k.data.data.person.photo;
    assert.match(url, /^\/api\/nfc\/photo\/[a-f0-9]{24}\?s=m&/);
    let r = await fetch(baseUrl + url);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get("content-type"), "image/jpeg");
    const { Jimp } = require("jimp");
    const img = await Jimp.read(Buffer.from(await r.arrayBuffer()));
    assert.deepStrictEqual([img.width, img.height], [360, 450]);

    // رابط معدَّل أو منتهي لا يعمل
    assert.strictEqual((await fetch(baseUrl + url.replace(/sig=.../, "sig=AAA"))).status, 404);
    assert.strictEqual((await fetch(baseUrl + url.replace("s=m", "s=s"))).status, 404, "size is part of the signature");
    assert.strictEqual((await fetch(baseUrl + url.replace(/e=\d+/, "e=1000"))).status, 404);

    // القارئ الثابت: نسخة 120×150 لشاشته
    const d = await check(U.key, { uid: UID.s1 });
    assert.match(d.data.photo, /s=s&/);
    r = await fetch(baseUrl + d.data.photo);
    const small = await Jimp.read(Buffer.from(await r.arrayBuffer()));
    assert.deepStrictEqual([small.width, small.height], [120, 150]);
    // بلا صورة: لا رابط
    assert.strictEqual((await check(U.key, { uid: UID.s2 })).data.photo, null);
  });

  test("removing the photo revokes it everywhere", async () => {
    const before = (await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s1 })).data.data.person.photo;
    const del = await api(`/api/nfc/photos/${U.s1Id}`, { method: "DELETE", token: U.dean });
    assert.strictEqual(del.status, 200);
    assert.strictEqual((await fetch(baseUrl + before)).status, 404, "old signed link stops working once the file is gone");
    const after = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s1 });
    assert.strictEqual(after.data.data.person.photo, null);
  });
});

test.describe("Bulk photos by student ID", () => {
  async function png(w = 300, h = 400) {
    const { Jimp } = require("jimp");
    return new Blob([await new Jimp({ width: w, height: h, color: 0x22aa66ff }).getBuffer("image/png")], { type: "image/png" });
  }
  test.before(async () => {
    const User = mongoose.model("User");
    await User.updateOne({ _id: U.s2Id }, { $set: { studentId: "IT21-0900" } });
    await User.updateOne({ _id: U.expId }, { $set: { studentId: "IT21-0901" } });
  });

  test("match reads student IDs from file names and reports problems before any upload", async () => {
    const names = ["IT21-0900.jpg", "it21-0901 (1).JPG", "IT21-0900.png", "XX99-0000.jpg", "صورة الطالب.jpg"];
    let r = await post("/api/nfc/photos/bulk/match", U.dean, { names });
    assert.strictEqual(r.status, 200, r.text);
    const st = r.data.data.rows.map(x => x.status);
    assert.deepStrictEqual(st, ["ok", "ok", "duplicate_file", "not_found", "bad_name"]);
    assert.strictEqual(r.data.data.rows[1].user._id, U.expId, "case and (1) suffix are ignored");
    assert.strictEqual(r.data.data.ok, 2);
    assert.strictEqual(r.data.data.problems, 3);
    assert.strictEqual((await post("/api/nfc/photos/bulk/match", U.s1, { names })).status, 403);
    assert.strictEqual((await post("/api/nfc/photos/bulk/match", U.dean, { names: [] })).status, 400);
  });

  test("browser-prepared copies are stored as-is; anything off falls back to server processing", async () => {
    const { Jimp } = require("jimp");
    const photos = require("../utils/nfcPhoto");
    const jpg = async (w, h) => new Jimp({ width: w, height: h, color: 0xaa5533ff }).getBuffer("image/jpeg", { quality: 80 });
    const m = await jpg(360, 450), sm = await jpg(120, 150);
    assert.deepStrictEqual(photos.jpegInfo(m), { w: 360, h: 450, baseline: true });
    assert.strictEqual(photos.jpegInfo(Buffer.from("nope")), null);

    const send = async (small) => {
      const fd = new FormData();
      fd.append("photos", new Blob([m], { type: "image/jpeg" }), "IT21-0901.jpg");
      if (small) fd.append("small", new Blob([small], { type: "image/jpeg" }), "IT21-0901.jpg");
      const r = await fetch(`${baseUrl}/api/nfc/photos/bulk`, { method: "POST", headers: { Authorization: `Bearer ${U.dean}` }, body: fd });
      return r.json();
    };
    const file = (k) => require("path").join(process.env.NFC_PHOTO_DIR, `${U.expId}${k === "s" ? ".s" : ""}.jpg`);
    assert.strictEqual((await send(sm)).data.saved, 1);
    assert.ok(fs.readFileSync(file("m")).equals(m), "fast path keeps the browser's bytes");
    assert.ok(fs.readFileSync(file("s")).equals(sm));
    // نسخة صغيرة بمقاس خاطئ: الخادم يعيد توليدها بنفسه
    assert.strictEqual((await send(await jpg(200, 200))).data.saved, 1);
    assert.deepStrictEqual(photos.jpegInfo(fs.readFileSync(file("s"))).w, 120);
  });

  test("bulk upload saves matched photos and reports the rest", async () => {
    const fd = new FormData();
    fd.append("photos", await png(), "IT21-0900.png");
    fd.append("photos", await png(), "XX99-0000.png");
    fd.append("photos", await png(30, 30), "IT21-0901.png");
    const res = await fetch(`${baseUrl}/api/nfc/photos/bulk`, { method: "POST", headers: { Authorization: `Bearer ${U.dean}` }, body: fd });
    const j = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(j));
    assert.strictEqual(j.data.saved, 1);
    assert.deepStrictEqual(j.data.results.map(x => x.status), ["ok", "not_found", "bad_image"]);
    const k = await post(`/api/nfc/readers/${U.readerId}/kiosk-check`, U.dean, { uid: UID.s2, direction: "in" });
    assert.ok(k.data.data.person.photo, "the gate now shows the bulk-uploaded photo");
    const m = await post("/api/nfc/photos/bulk/match", U.dean, { names: ["IT21-0900.jpg"] });
    assert.strictEqual(m.data.data.replacing, 1, "a second pass is flagged as replacing");

    const many = new FormData();
    for (let i = 0; i < 11; i++) many.append("photos", await png(), `IT21-0900-${i}.png`);
    const tooMany = await fetch(`${baseUrl}/api/nfc/photos/bulk`, { method: "POST", headers: { Authorization: `Bearer ${U.dean}` }, body: many });
    assert.strictEqual(tooMany.status, 400);
  });
});

test.after(() => { try { require("fs").rmSync(process.env.NFC_PHOTO_DIR, { recursive: true, force: true }); } catch { /* */ } });
