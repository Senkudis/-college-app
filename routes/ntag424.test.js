/**
 * ntag424.test.js — بطاقات NTAG 424 DNA (SUN).
 * متجهات NXP الرسمية (AN12196) و RFC 4493، ثم التكامل: المحاضرة والبوابة وصفحة
 * التحقق العامة ومنع إعادة استخدام الرابط، وأداة التهيئة التي لا تكشف المفتاح الرئيسي.
 */
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const mongoose = require("mongoose");

process.env.NFC_ATTENDANCE_ENABLED = "true";
const META = crypto.randomBytes(16).toString("hex");
const MASTER = crypto.randomBytes(16).toString("hex");
process.env.NTAG_SDM_META_KEY = META;
process.env.NTAG_SDM_MASTER_KEY = MASTER;
delete process.env.NTAG_SDM_SHARED_KEY;
delete process.env.NTAG_SDM_TRIAL_ZERO;

const { resetDB, startServer, stopServer, seedUser, getStore } = require("./test-helper");
const ntag = require("../utils/ntag424");

const H = (s) => Buffer.from(s, "hex");

/** محاكاة بطاقة: تولّد picc_data و cmac كما تفعل NTAG 424 عند كل قراءة */
function cardTap(uidHex, counter, { meta = H(META), fileKey = null } = {}) {
  const plain = Buffer.alloc(16);
  plain[0] = 0xc7; // مرآة UID + عداد، طول UID = 7
  H(uidHex).copy(plain, 1);
  plain.writeUIntLE(counter, 8, 3);
  crypto.randomBytes(5).copy(plain, 11);
  const picc = ntag.aesCbc(meta, Buffer.alloc(16), plain).toString("hex").toUpperCase();
  const fk = fileKey || ntag.diversify(H(MASTER), uidHex, 1);
  const ctr = Buffer.alloc(3); ctr.writeUIntLE(counter, 0, 3);
  return { picc_data: picc, cmac: ntag.sdmMac(fk, H(uidHex), ctr) };
}

test.describe("NTAG 424 crypto (official vectors)", () => {
  test("AES-CMAC matches RFC 4493", () => {
    const k = H("2b7e151628aed2a6abf7158809cf4f3c");
    assert.strictEqual(ntag.cmac(k).toString("hex"), "bb1d6929e95937287fa37d129b756746");
    assert.strictEqual(ntag.cmac(k, H("6bc1bee22e409f96e93d7e117393172a")).toString("hex"), "070a16b46b4d4144f79bdd9dd04a287c");
    assert.strictEqual(ntag.cmac(k, H("6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411")).toString("hex"), "dfa66747de9ae63030ca32611497c827");
  });

  test("SUN message from NXP AN12196 decrypts and verifies", () => {
    const p = ntag.decryptPicc(Buffer.alloc(16), "EF963FF7828658A599F3041510671E88");
    assert.strictEqual(p.uid, "04DE5F1EACC040");
    assert.strictEqual(p.counter, 61);
    assert.strictEqual(ntag.sdmMac(Buffer.alloc(16), p.uidBytes, p.ctrBytes), "94EED9EE65337086");
  });

  test("EV2 session keys and CRC32NK match AN12196", () => {
    const s = ntag.ev2SessionKeys(Buffer.alloc(16), H("13C5DB8A5930439FC3DEF9A4C675360F"), H("B9E2FC789B64BF237CCCAA20EC7E6E48"));
    assert.strictEqual(s.enc.toString("hex").toUpperCase(), "1309C877509E5A215007FF0ED19CA564");
    assert.strictEqual(s.mac.toString("hex").toUpperCase(), "4C6626F5E72EA694202139295C7A7FC7");
    assert.strictEqual(ntag.crc32nk(H("F3847D627727ED3BC9C4CC050489B966")).toString("hex"), "789dfadc");
  });

  test("NDEF file offsets point at the placeholders", () => {
    const f = ntag.ndefSunFile("college.example/card.html");
    const txt = f.file.toString("latin1");
    assert.strictEqual(txt.slice(f.piccOffset, f.piccOffset + 32), "0".repeat(32));
    assert.strictEqual(txt.slice(f.macOffset, f.macOffset + 16), "0".repeat(16));
    assert.strictEqual(txt.slice(f.piccOffset - 10, f.piccOffset), "picc_data=");
    const fs = ntag.sdmFileSettings(f);
    assert.strictEqual(fs.length, 15);
    assert.strictEqual(fs.readUIntLE(6, 3), f.piccOffset);
    assert.strictEqual(fs.readUIntLE(12, 3), f.macOffset);
  });

  test("keys are per card: one card's key does not verify another", () => {
    const a = cardTap("04112233445566", 1);
    assert.strictEqual(ntag.verifySun({ piccData: a.picc_data, cmac: a.cmac }).ok, true);
    const forged = cardTap("04112233445566", 2, { fileKey: ntag.diversify(H(MASTER), "04AABBCCDDEEFF", 1) });
    assert.strictEqual(ntag.verifySun({ piccData: forged.picc_data, cmac: forged.cmac }).reason, "bad_mac");
  });
});

let baseUrl;
const batchA = "6688f444e444444444444a41";
const subjectId = "6688f555e555555555555a51";
const U = {};
const CARD = { s1: "04A1A2A3A4A5A6", s2: "04B1B2B3B4B5B6", lost: "04C1C2C3C4C5C6", free: "04D1D2D3D4D5D6" };
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body = options.body;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const r = await fetch(`${baseUrl}${path}`, { method: options.method || "GET", headers, body });
  const text = await r.text(); let data = {}; try { data = JSON.parse(text); } catch { /* */ }
  return { status: r.status, data, text };
}
const post = (path, token, body) => api(path, { method: "POST", token, body: body || {} });
const verify = (t) => api(`/api/nfc/sun/verify?picc_data=${t.picc_data}&cmac=${t.cmac}`);

test.describe("NTAG 424 in the platform", () => {
  let sessionId;
  test.before(async () => {
    const server = await startServer();
    baseUrl = `http://localhost:${server.port}`;
    resetDB();
    await mongoose.model("Batch").create({ _id: batchA, name: "دفعة 424", code: "N424", status: "active" });
    const dean = await seedUser("Dean T", "dean.424@college.edu", "password123", "dean");
    const doc = await seedUser("Doctor T", "doc.424@college.edu", "password123", "doctor", { batches: [batchA] });
    U.dean = dean.token; U.doc = doc.token;
    for (const k of ["s1", "s2", "lost"]) {
      const s = await seedUser(`Ahmed ${k} Ali`, `${k}.424@college.edu`, "123456", "student", { batch: batchA, studentId: `424-${k}` });
      U[k + "Id"] = String(s.user._id);
    }
    const C = mongoose.model("NfcCard");
    await C.create({ uid: CARD.s1, user: U.s1Id, status: "active", expiresAt: new Date("2030-06-30") });
    await C.create({ uid: CARD.s2, user: U.s2Id, status: "active" });
    await C.create({ uid: CARD.lost, user: U.lostId, status: "lost" });
    await mongoose.model("Subject").create({ _id: subjectId, name: "أمن", level: "1", doctor: doc.user._id, batches: [batchA] });
    const r = await post("/api/nfc/sessions", U.doc, { subject_id: subjectId, duration_minutes: 15 });
    sessionId = r.data.data.session._id;
  });
  test.after(async () => { await stopServer(); });

  test("lecture: a genuine tap is accepted, the same link again is a copy, a forged one is rejected", async () => {
    const t = cardTap(CARD.s1, 10);
    let r = await post("/api/nfc/tap", U.doc, { session_id: sessionId, sun: t });
    assert.strictEqual(r.data.data.result, "accepted", r.text);
    assert.strictEqual(r.data.data.student.name, "Ahmed s1 Ali");
    r = await post("/api/nfc/tap", U.doc, { session_id: sessionId, sun: t });
    assert.strictEqual(r.data.data.reason, "sun_replay");
    const bad = { ...cardTap(CARD.s2, 3), cmac: "0011223344556677" };
    r = await post("/api/nfc/tap", U.doc, { session_id: sessionId, sun: bad });
    assert.strictEqual(r.data.data.reason, "invalid_sun");
    const card = getStore("NfcCard").find(c => c.uid === CARD.s1);
    assert.strictEqual(card.sdmCounter, 10);
    assert.strictEqual(card.cardType, "ntag424");
  });

  test("offline sync accepts an older counter (queued tap) but flags it", async () => {
    await post("/api/nfc/tap", U.doc, { session_id: sessionId, sun: cardTap(CARD.s2, 20) });
    const r = await post("/api/nfc/tap/batch", U.doc, { items: [
      { session_id: sessionId, client_event_id: "sun-off-01", client_tapped_at: new Date().toISOString(), sun: cardTap(CARD.s2, 15) }
    ] });
    assert.strictEqual(r.data.data.results[0].result, "duplicate", r.text);
    assert.ok(r.data.data.results[0].flags.includes("sun_out_of_order"));
  });

  test("public verify: first name, batch and validity only; refresh is fine; a copy is caught", async () => {
    const t = cardTap(CARD.s1, 11);
    let r = await verify(t);
    assert.strictEqual(r.status, 200, r.text);
    const d = r.data.data;
    assert.strictEqual(d.status, "authentic");
    assert.strictEqual(d.firstName, "Ahmed");
    assert.strictEqual(d.batch, "دفعة 424");
    assert.ok(d.validUntil);
    assert.ok(!r.text.includes("424-s1"), "no university ID");
    assert.ok(!/photo/i.test(r.text), "no photo");
    r = await verify(t);
    assert.strictEqual(r.data.data.status, "authentic", "reopening within 2 minutes");
    assert.strictEqual(r.data.data.repeat, true);
    r = await verify(cardTap(CARD.s1, 9));
    assert.strictEqual(r.data.data.status, "copied");
    r = await verify({ ...cardTap(CARD.s1, 50), cmac: "AAAAAAAAAAAAAAAA" });
    assert.strictEqual(r.data.data.status, "invalid");
    assert.strictEqual((await verify(cardTap(CARD.lost, 1))).data.data.status, "inactive");
    assert.strictEqual((await verify(cardTap(CARD.free, 1))).data.data.status, "unregistered");
  });

  test("gate kiosk uses the verified UID, and denies a copied link with an alert", async () => {
    const reader = await post("/api/nfc/readers", U.dean, { name: "بوابة 424", direction: "both" });
    assert.ok(reader.status < 300, reader.text);
    const rid = reader.data.data.reader?._id || reader.data.data._id;
    const t = cardTap(CARD.s2, 30);
    let r = await post(`/api/nfc/readers/${rid}/kiosk-check`, U.dean, { sun: t, direction: "in" });
    assert.strictEqual(r.data.data.decision, "allow", r.text);
    r = await post(`/api/nfc/readers/${rid}/kiosk-check`, U.dean, { sun: t, direction: "in" });
    assert.strictEqual(r.data.data.decision, "deny");
    assert.strictEqual(r.data.data.reason, "sun_replay");
    const ev = getStore("NfcGateEvent").find(e => e.reason === "sun_replay");
    assert.ok(ev.flags.includes("alert"));
  });

  test("a 424 card is refused by its UID alone (a copied UID), at the kiosk and at the ESP32 reader", async () => {
    // CARD.s2 became ntag424 on its first signed tap in the previous test
    const reader = await post("/api/nfc/readers", U.dean, { name: "بوابة رئيسية 424", direction: "in" });
    const rid = reader.data.data.reader?._id || reader.data.data._id;
    const key = reader.data.data.key;
    assert.ok(key, reader.text);
    let r = await post(`/api/nfc/readers/${rid}/kiosk-check`, U.dean, { uid: CARD.s2, direction: "in" });
    assert.strictEqual(r.data.data.decision, "deny", r.text);
    assert.strictEqual(r.data.data.reason, "sun_required");
    const dev = (body) => api("/api/nfc/gate/check", { method: "POST", body, headers: { "X-Reader-Key": key } });
    r = await dev({ uid: CARD.s2, direction: "in" });
    assert.strictEqual(r.data.decision, "deny", r.text);
    assert.strictEqual(r.data.reason, "sun_required");
    r = await dev({ uid: CARD.s2, sun: cardTap(CARD.s2, 40), direction: "in" });
    assert.strictEqual(r.data.decision, "allow", r.text);
    const ev = getStore("NfcGateEvent").filter(e => e.reason === "sun_required");
    assert.ok(ev.length >= 2 && ev.every(e => e.flags.includes("alert")));
  });

  test("offline events carry the signed link: a queued genuine tap is fine, a copied one is flagged", async () => {
    const reader = await post("/api/nfc/readers", U.dean, { name: "بوابة خلفية 424", direction: "in" });
    const key = reader.data.data.key;
    const now = Math.floor(Date.now() / 1000);
    const events = [
      { client_event_id: "off424-a", uid: CARD.s2, sun: cardTap(CARD.s2, 35), decision: "allow", at: now - 60, direction: "in" },
      { client_event_id: "off424-b", uid: CARD.s2, sun: { ...cardTap(CARD.s2, 36), cmac: "0011223344556677" }, decision: "allow", at: now - 30, direction: "in" },
      { client_event_id: "off424-c", uid: CARD.s2, decision: "allow", at: now - 10, direction: "in" }
    ];
    const r = await api("/api/nfc/gate/events", { method: "POST", body: { events }, headers: { "X-Reader-Key": key } });
    assert.strictEqual(r.status, 200, r.text);
    const res = Object.fromEntries(r.data.results.map(x => [x.client_event_id, x]));
    assert.strictEqual(res["off424-a"].server_decision, "allow", "older counter than the last online tap: accepted, flagged");
    assert.strictEqual(res["off424-b"].server_decision, "deny");
    assert.strictEqual(res["off424-c"].server_decision, "deny", "UID only for a 424 card");
    const stored = getStore("NfcGateEvent");
    const a = stored.find(e => /off424-a$/.test(e.clientEventId));
    assert.ok(a.flags.includes("sun_out_of_order"));
    const b = stored.find(e => /off424-b$/.test(e.clientEventId));
    assert.ok(b.flags.includes("offline_mismatch") && b.flags.includes("alert"));
  });

  test("provisioning hands out one card's keys only, to the dean, and is audited", async () => {
    assert.strictEqual((await post("/api/nfc/ntag/provision", U.doc, { uid: CARD.free })).status, 403);
    assert.strictEqual((await post("/api/nfc/ntag/provision", U.dean, { uid: "04A1B2C3" })).status, 400, "7-byte UID only");
    const r = await post("/api/nfc/ntag/provision", U.dean, { uid: CARD.free });
    assert.strictEqual(r.status, 200, r.text);
    const k = r.data.data.keys;
    assert.strictEqual(k.k1, ntag.diversify(H(MASTER), CARD.free, 1).toString("hex"));
    assert.strictEqual(k.k2, META);
    assert.ok(!r.text.includes(MASTER), "the master key never leaves the server");
    assert.ok(r.data.data.url.endsWith("/card.html"));
    assert.ok(getStore("NfcAudit").some(a => a.action === "ntag.provision"));
  });
});
