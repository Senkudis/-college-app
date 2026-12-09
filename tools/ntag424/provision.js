#!/usr/bin/env node
/**
 * تهيئة بطاقات NTAG 424 DNA بقارئ USB (ACR122U أو أي قارئ PC/SC يدعم ISO 14443-4).
 *
 * لكل بطاقة توضع على القارئ:
 *   1) يقرأ معرّفها (UID) ويطلب مفاتيحها من الخادم (/api/nfc/ntag/provision) — المفتاح الرئيسي
 *      لا يغادر الخادم، والأداة لا تحفظ أي مفتاح على القرص.
 *   2) يكتب رابط SUN في ملف NDEF (البطاقة جديدة: الكتابة حرة بمفاتيح المصنع).
 *   3) يصادق بمفتاح المصنع 0 (AuthenticateEV2First) ويفعّل SDM على ملف NDEF.
 *   4) يغيّر المفاتيح 1 و 2 ثم 0 — بعدها لا يمكن إعادة تهيئة البطاقة إلا بمفتاحها.
 *   5) يقرأ الرابط من البطاقة ويتحقق منه عبر الخادم (/api/nfc/sun/verify).
 *   6) اختياري: يربط البطاقة بطالب برقمه الجامعي (--student).
 *
 * التشغيل (على جهاز نظيف، لا الجهاز المصاب):
 *   cd tools/ntag424 && npm install
 *   node provision.js --server https://<الدومين> [--mode diversified|shared] [--student 2024-cs-001] [--dry-run]
 *
 * --dry-run يقرأ المعرّف ويطلب المفاتيح ويطبع الأوامر دون الكتابة على البطاقة.
 * جرّب على بطاقة واحدة أولاً وتأكد أن الخطوة 5 تقول "أصلية" قبل تهيئة دفعة كاملة.
 */
"use strict";
const readline = require("readline");
const path = require("path");
const crypto = require("crypto");
const ntag = require(path.join(__dirname, "..", "..", "utils", "ntag424.js"));

/* ───────────── المعاملات ───────────── */
const args = process.argv.slice(2);
const opt = (name, def = null) => { const i = args.indexOf("--" + name); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true) : def; };
const SERVER = String(opt("server", "") || "").replace(/\/+$/, "");
const MODE = opt("mode", null);
const STUDENT = opt("student", null);
const DRY = Boolean(opt("dry-run", false));
if (!/^https?:\/\//.test(SERVER)) {
  console.error("الاستخدام: node provision.js --server https://<الدومين> [--mode diversified|shared] [--student <الرقم الجامعي>] [--dry-run]");
  process.exit(1);
}

/* ───────────── الخادم ───────────── */
let token = null;
async function api(p, { method = "GET", body } = {}) {
  const r = await fetch(SERVER + p, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error(j.message || `HTTP ${r.status}`);
  return j.data !== undefined ? j.data : j;
}
function ask(q, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(q)) rl.output.write(s); else rl.output.write("*"); };
    rl.question(q, (a) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(a.trim()); });
  });
}
async function login() {
  // حساب العميد أو المشرف: كلمة المرور تُكتب في هذه الطرفية فقط ولا تُحفظ
  const email = await ask("بريد حساب العميد/المشرف: ");
  const password = await ask("كلمة المرور: ", true);
  const r = await fetch(SERVER + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  const j = await r.json().catch(() => ({}));
  token = j.token || j.data?.token;
  if (!r.ok || !token) throw new Error(j.message || "فشل تسجيل الدخول");
}

/* ───────────── البطاقة ───────────── */
const hex = (b) => Buffer.from(b).toString("hex").toUpperCase();
function sw(resp) { return resp.subarray(resp.length - 2).readUInt16BE(0); }
async function tx(reader, apdu, label, okSW = [0x9000, 0x9100]) {
  if (DRY) { console.log(`   [dry] ${label}: ${hex(apdu)}`); return Buffer.from([0x91, 0x00]); }
  const resp = await reader.transmit(apdu, 512);
  const s = sw(resp);
  if (!okSW.includes(s)) throw new Error(`${label}: الرد ${s.toString(16).toUpperCase()}`);
  return resp;
}
const isoSelectApp = Buffer.from("00A4040C07D276000085010100", "hex");
const isoSelectNdef = Buffer.from("00A4000C02E10400", "hex");

async function writeNdef(reader, file) {
  await tx(reader, isoSelectApp, "اختيار التطبيق");
  await tx(reader, isoSelectNdef, "اختيار ملف NDEF");
  for (let off = 0; off < file.length; off += 48) {
    const chunk = file.subarray(off, off + 48);
    const apdu = Buffer.concat([Buffer.from([0x00, 0xd6, (off >> 8) & 0xff, off & 0xff, chunk.length]), chunk]);
    await tx(reader, apdu, `كتابة NDEF @${off}`);
  }
}

async function authenticate(reader, key, keyNo = 0) {
  const r1 = await tx(reader, Buffer.from([0x90, 0x71, 0x00, 0x00, 0x02, keyNo, 0x00, 0x00]), "المصادقة (1)", [0x91af]);
  if (DRY) return { enc: Buffer.alloc(16), mac: Buffer.alloc(16), ti: Buffer.alloc(4), ctr: 0 };
  const rndB = ntag.aesCbc(key, Buffer.alloc(16), r1.subarray(0, 16), true);
  const rndA = crypto.randomBytes(16);
  const part2 = ntag.aesCbc(key, Buffer.alloc(16), Buffer.concat([rndA, ntag.rotl(rndB)]));
  const r2 = await tx(reader, Buffer.concat([Buffer.from([0x90, 0xaf, 0x00, 0x00, 0x20]), part2, Buffer.from([0x00])]), "المصادقة (2)", [0x9100]);
  const d = ntag.aesCbc(key, Buffer.alloc(16), r2.subarray(0, 32), true);
  const ti = d.subarray(0, 4), rndAr = d.subarray(4, 20);
  if (!rndAr.equals(ntag.rotl(rndA))) throw new Error("فشل التحقق من رد البطاقة أثناء المصادقة");
  return { ...ntag.ev2SessionKeys(key, rndA, rndB), ti: Buffer.from(ti), ctr: 0 };
}

async function fullCmd(reader, sess, cmd, header, data, label, expectMac = true) {
  const c = ntag.ev2FullCommand(sess, cmd, header, data);
  const resp = await tx(reader, c.apdu, label);
  if (DRY) { sess.ctr++; return; }
  const body = resp.subarray(0, resp.length - 2);
  if (expectMac && !c.verify(body, 0x00)) throw new Error(`${label}: توقيع رد البطاقة غير صحيح`);
  if (!expectMac) sess.ctr++;
}

async function readUrl(reader) {
  await tx(reader, isoSelectApp, "اختيار التطبيق");
  await tx(reader, isoSelectNdef, "اختيار ملف NDEF");
  const head = await tx(reader, Buffer.from("00B0000002", "hex"), "قراءة الطول");
  const len = head.readUInt16BE(0);
  const body = await tx(reader, Buffer.from([0x00, 0xb0, 0x00, 0x02, Math.min(len, 250)]), "قراءة الرابط");
  const rec = body.subarray(0, body.length - 2);
  const prefix = rec[4] === 0x04 ? "https://" : rec[4] === 0x03 ? "http://" : "";
  return prefix + rec.subarray(5).toString("ascii");
}

async function provision(reader, uid) {
  console.log(`\nبطاقة ${uid}`);
  if (uid.length !== 14) throw new Error("ليست بطاقة NTAG 424 (المعرّف ليس 7 بايت)");
  const p = await api("/api/nfc/ntag/provision", { method: "POST", body: { uid, ...(MODE ? { mode: MODE } : {}) } });
  const k0 = Buffer.from(p.keys.k0, "hex"), k1 = Buffer.from(p.keys.k1, "hex"), k2 = Buffer.from(p.keys.k2, "hex");
  const zero = Buffer.alloc(16);
  const nd = ntag.ndefSunFile(p.url);
  console.log(` 1) الوضع: ${p.mode} — الرابط: ${nd.url.replace(/picc_data=0+&cmac=0+/, "picc_data=…&cmac=…")}`);

  console.log(" 2) كتابة رابط SUN");
  await writeNdef(reader, nd.file);
  console.log(" 3) المصادقة بمفتاح المصنع وتفعيل SDM");
  const sess = await authenticate(reader, zero, 0);
  await fullCmd(reader, sess, 0x5f, Buffer.from([0x02]), ntag.sdmFileSettings(nd), "إعدادات الملف");
  console.log(" 4) تغيير المفاتيح 1 و 2 ثم 0");
  await fullCmd(reader, sess, 0xc4, Buffer.from([0x01]), ntag.changeKeyData(1, 0, k1, zero), "تغيير المفتاح 1");
  await fullCmd(reader, sess, 0xc4, Buffer.from([0x02]), ntag.changeKeyData(2, 0, k2, zero), "تغيير المفتاح 2");
  await fullCmd(reader, sess, 0xc4, Buffer.from([0x00]), ntag.changeKeyData(0, 0, k0, zero), "تغيير المفتاح 0", false);
  // تصفير مفاتيح هذه البطاقة من الذاكرة
  k0.fill(0); k1.fill(0); k2.fill(0);
  if (DRY) { console.log(" (تجربة جافة — لم يُكتب شيء)"); return; }

  console.log(" 5) قراءة الرابط والتحقق منه عبر الخادم");
  const url = await readUrl(reader);
  const q = new URL(url).searchParams;
  const v = await api(`/api/nfc/sun/verify?picc_data=${q.get("picc_data")}&cmac=${q.get("cmac")}`);
  if (!["authentic", "unregistered", "inactive"].includes(v.status)) throw new Error(`التحقق فشل: ${v.status}`);
  console.log(`    النتيجة: ${v.status === "unregistered" ? "أصلية (غير مربوطة بعد)" : v.status}`);

  if (STUDENT) {
    console.log(` 6) ربط البطاقة بالطالب ${STUDENT}`);
    await api("/api/nfc/cards/issue", { method: "POST", body: { uid, studentId: STUDENT, cardType: "ntag424" } });
  }
  console.log(" تمت التهيئة.");
}

/* ───────────── التشغيل ───────────── */
(async () => {
  let NFC;
  try { ({ NFC } = require("nfc-pcsc")); }
  catch { console.error("ثبّت المكتبة أولاً: cd tools/ntag424 && npm install"); process.exit(1); }
  await login();
  console.log("ضع البطاقة على القارئ. للخروج: Ctrl+C");
  const nfc = new NFC();
  let busy = false;
  nfc.on("reader", (reader) => {
    reader.autoProcessing = false; // نرسل الأوامر بأنفسنا
    console.log(`القارئ: ${reader.reader.name}`);
    reader.on("card", async (card) => {
      if (busy) return;
      busy = true;
      try {
        // UID عبر أمر GET DATA القياسي في PC/SC
        const r = await reader.transmit(Buffer.from("FFCA000000", "hex"), 12);
        if (sw(r) !== 0x9000) throw new Error("تعذّرت قراءة المعرّف");
        await provision(reader, hex(r.subarray(0, r.length - 2)));
      } catch (e) {
        console.error(" خطأ:", e.message);
        if (/6982|919D|91AE/i.test(e.message)) console.error(" البطاقة مهيأة من قبل (المفاتيح ليست مفاتيح المصنع).");
      } finally {
        busy = false;
        console.log("ارفع البطاقة وضع التالية.");
      }
    });
    reader.on("error", (e) => console.error("خطأ القارئ:", e.message));
  });
  nfc.on("error", (e) => console.error("خطأ PC/SC:", e.message));
})().catch((e) => { console.error(e.message); process.exit(1); });
