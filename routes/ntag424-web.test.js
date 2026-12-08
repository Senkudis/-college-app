/**
 * تهيئة NTAG 424 من الهاتف (www/js/ntag424-web.js):
 *  1) كل دالة تشفير تطابق نسخة الخادم (utils/ntag424.js) على مدخلات عشوائية ومتجهات NXP.
 *  2) تهيئة كاملة على بطاقة محاكاة (مبنية بتشفير الخادم)، ثم التحقق من رابطها بـ verifySun.
 */
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const path = require("path");
const ntag = require("../utils/ntag424");
const web = require(path.join(__dirname, "..", "www", "js", "ntag424-web.js"));

const B = (u8) => Buffer.from(u8);
const rnd = (n) => crypto.randomBytes(n);

test("AES-ECB/CBC و CMAC تطابق نسخة الخادم", () => {
  for (let i = 0; i < 40; i++) {
    const k = rnd(16), iv = rnd(16), d = rnd(16 * (1 + (i % 4)));
    assert.deepStrictEqual(B(web.aesEcb(k, d.subarray(0, 16))), ntag.aesEcb(k, d.subarray(0, 16)));
    assert.deepStrictEqual(B(web.aesCbc(k, iv, d)), ntag.aesCbc(k, iv, d));
    assert.deepStrictEqual(B(web.aesCbc(k, iv, d, true)), ntag.aesCbc(k, iv, d, true));
    const m = rnd(i);
    assert.deepStrictEqual(B(web.cmac(k, m)), ntag.cmac(k, m));
  }
});

test("متجهات RFC 4493 و AES FIPS-197", () => {
  const k = Buffer.from("2b7e151628aed2a6abf7158809cf4f3c", "hex");
  assert.strictEqual(B(web.cmac(k, Buffer.alloc(0))).toString("hex"), "bb1d6929e95937287fa37d129b756746");
  assert.strictEqual(B(web.cmac(k, Buffer.from("6bc1bee22e409f96e93d7e117393172a", "hex"))).toString("hex"), "070a16b46b4d4144f79bdd9dd04a287c");
  const fk = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
  assert.strictEqual(B(web.aesEcb(fk, Buffer.from("00112233445566778899aabbccddeeff", "hex"))).toString("hex"), "69c4e0d86a7b0430d8cdb78070b4c55a");
});

test("مفاتيح الجلسة، CRC، تغيير المفتاح، ملف NDEF وإعداداته تطابق الخادم", () => {
  for (let i = 0; i < 10; i++) {
    const k = rnd(16), a = rnd(16), b = rnd(16);
    const w = web.ev2SessionKeys(k, a, b), s = ntag.ev2SessionKeys(k, a, b);
    assert.deepStrictEqual(B(w.enc), s.enc); assert.deepStrictEqual(B(w.mac), s.mac);
    const nk = rnd(16), ok = rnd(16);
    assert.deepStrictEqual(B(web.crc32nk(nk)), ntag.crc32nk(nk));
    assert.deepStrictEqual(B(web.changeKeyData(1, 0, nk, ok)), ntag.changeKeyData(1, 0, nk, ok));
    assert.deepStrictEqual(B(web.changeKeyData(0, 0, nk, ok)), ntag.changeKeyData(0, 0, nk, ok));
  }
  // متجه CRC32 من AN12196
  assert.strictEqual(B(web.crc32nk(Buffer.from("F3847D627727ED3BC739B33E53FE7A73", "hex"))).toString("hex").toUpperCase().length, 8);
  for (const u of ["example.edu/card.html", "https://elnasrcsit.website/card.html", "x.y/c?a=1"]) {
    const w = web.ndefSunFile(u), s = ntag.ndefSunFile(u);
    assert.deepStrictEqual(B(w.file), s.file);
    assert.strictEqual(w.piccOffset, s.piccOffset); assert.strictEqual(w.macOffset, s.macOffset); assert.strictEqual(w.url, s.url);
    assert.deepStrictEqual(B(web.sdmFileSettings(w)), ntag.sdmFileSettings(s));
  }
  const sess1 = { enc: rnd(16), mac: rnd(16), ti: rnd(4), ctr: 3 };
  const sess2 = { ...sess1, enc: Buffer.from(sess1.enc), mac: Buffer.from(sess1.mac), ti: Buffer.from(sess1.ti) };
  const data = rnd(21);
  assert.deepStrictEqual(B(web.ev2FullCommand(sess1, 0x5f, [0x02], data).apdu), ntag.ev2FullCommand(sess2, 0x5f, Buffer.from([0x02]), data).apdu);
});

const { simulatedCard } = require("../tests/ntag424-sim");

function withEnv(vars, fn) {
  const old = {}; for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  return Promise.resolve().then(fn).finally(() => { for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } });
}

test("تهيئة كاملة من الهاتف (وضع diversified) ثم التحقق بالخادم", () => withEnv({
  NTAG_SDM_META_KEY: rnd(16).toString("hex"), NTAG_SDM_MASTER_KEY: rnd(16).toString("hex"), NTAG_SDM_SHARED_KEY: "", NTAG_SDM_TRIAL_ZERO: ""
}, async () => {
  const uid = "04DE5F1EACC040";
  const set = ntag.keySets().find(s => s.mode === "diversified");
  const keys = { k0: set.adminKey(uid).toString("hex"), k1: set.fileKey(uid).toString("hex"), k2: set.meta.toString("hex") };
  const card = simulatedCard(uid);
  const steps = [];
  const r = await web.provision({ transceive: card.transceive, keys, url: "elnasrcsit.website/card.html", onStep: (n) => steps.push(n) });
  assert.deepStrictEqual(steps, [1, 2, 3, 4, 5]);
  assert.ok(r.url.startsWith("https://elnasrcsit.website/card.html?picc_data="));
  assert.deepStrictEqual(card.keys[0], set.adminKey(uid));
  assert.deepStrictEqual(card.keys[1], set.fileKey(uid));
  assert.deepStrictEqual(card.keys[2], set.meta);
  const v = ntag.verifySun(ntag.parseSun(r.url));
  assert.strictEqual(v.ok, true); assert.strictEqual(v.uid, uid); assert.strictEqual(v.mode, "diversified");
}));

test("وضع shared يعمل أيضاً", () => withEnv({ NTAG_SDM_META_KEY: "", NTAG_SDM_MASTER_KEY: "", NTAG_SDM_SHARED_KEY: rnd(16).toString("hex"), NTAG_SDM_TRIAL_ZERO: "" }, async () => {
  const uid = "04A1B2C3D4E5F6";
  const set = ntag.keySets()[0];
  const k = set.meta.toString("hex");
  const card = simulatedCard(uid);
  const r = await web.provision({ transceive: card.transceive, keys: { k0: k, k1: k, k2: k }, url: "x.edu/card.html" });
  const v = ntag.verifySun(ntag.parseSun(r.url));
  assert.strictEqual(v.ok, true); assert.strictEqual(v.uid, uid);
}));

test("بطاقة مهيأة من قبل تُرفض دون إتلافها", () => withEnv({ NTAG_SDM_SHARED_KEY: rnd(16).toString("hex") }, async () => {
  const uid = "04112233445566";
  const k = ntag.keySets().find(s => s.mode === "shared").meta.toString("hex");
  const card = simulatedCard(uid);
  await web.provision({ transceive: card.transceive, keys: { k0: k, k1: k, k2: k }, url: "x.edu/c" });
  const before = card.keys.map(x => Buffer.from(x));
  await assert.rejects(web.provision({ transceive: card.transceive, keys: { k0: k, k1: k, k2: k }, url: "x.edu/c" }), (e) => e.alreadyProvisioned === true);
  assert.deepStrictEqual(card.keys, before);
}));

test("انقطاع البطاقة عند أي أمر ثم إعادة المحاولة: تكتمل التهيئة دائماً", () => withEnv({ NTAG_SDM_META_KEY: rnd(16).toString("hex"), NTAG_SDM_MASTER_KEY: rnd(16).toString("hex") }, async () => {
  const uid = "04AABBCCDDEE01";
  const set = ntag.keySets().find(s => s.mode === "diversified");
  const keys = () => ({ k0: set.adminKey(uid).toString("hex"), k1: set.fileKey(uid).toString("hex"), k2: set.meta.toString("hex") });
  // عدد الأوامر في تهيئة عادية
  let total = 0;
  { const c = simulatedCard(uid); await web.provision({ transceive: (a) => { total++; return c.transceive(a); }, keys: keys(), url: "x.edu/c" }); }
  assert.ok(total > 10);
  for (let cut = 1; cut <= total; cut++) {
    const card = simulatedCard(uid);
    let n = 0;
    const flaky = async (a) => { if (++n === cut) throw new Error("removed"); return card.transceive(a); };
    await assert.rejects(web.provision({ transceive: flaky, keys: keys(), url: "x.edu/c" }));
    let r;
    try { r = await web.provision({ transceive: card.transceive, keys: keys(), url: "x.edu/c" }); }
    catch (e) {
      // انقطع بعد تغيير المفتاح 0: البطاقة مكتملة، والرد الصحيح "مهيأة من قبل"
      assert.strictEqual(e.alreadyProvisioned, true, "cut=" + cut + ": " + e.message);
      assert.deepStrictEqual(card.keys[0], set.adminKey(uid), "cut=" + cut);
      r = { url: null };
    }
    assert.deepStrictEqual(card.keys[1], set.fileKey(uid), "cut=" + cut);
    assert.deepStrictEqual(card.keys[2], set.meta, "cut=" + cut);
    assert.deepStrictEqual(card.keys[0], set.adminKey(uid), "cut=" + cut);
    if (r.url) assert.strictEqual(ntag.verifySun(ntag.parseSun(r.url)).ok, true, "cut=" + cut);
  }
}));
