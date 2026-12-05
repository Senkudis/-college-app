/**
 * NTAG 424 DNA — التحقق من رسائل SUN (Secure Unique NFC) وأدوات التهيئة.
 *
 * البطاقة تكتب عند كل قراءة رابطاً فيه:
 *   picc_data = AES(SDMMetaReadKey, [Tag | UID(7) | Counter(3) | padding])   — 16 بايت
 *   cmac      = CMAC مختصر (8 بايت) بمفتاح جلسة مشتق من SDMFileReadKey + UID + Counter
 * فالرابط يتغير مع كل لمسة: نسخه يُكشف لأن العدّاد لا يتقدم، وتزويره يحتاج المفتاح.
 *
 * المرجع: NXP AN12196 (NTAG 424 DNA features and hints) و NT4H2421Gx datasheet.
 *
 * أوضاع المفاتيح (كلها تُولَّد على الخادم ولا تُكتب يدوياً):
 *   diversified — للإنتاج: SDMMetaReadKey مشترك (NTAG_SDM_META_KEY)، ومفتاح القراءة
 *                 ومفتاح الإدارة مشتقان لكل بطاقة من NTAG_SDM_MASTER_KEY + UID.
 *                 تسرب مفتاح بطاقة واحدة لا يكشف غيرها.
 *   shared      — للتجربة بالهاتف (NXP TagWriter): مفتاح واحد لكل البطاقات (NTAG_SDM_SHARED_KEY).
 *   trial_zero  — بطاقات بمفاتيح المصنع (أصفار) — تجربة عرض فقط، غير آمنة (NTAG_SDM_TRIAL_ZERO=true).
 */
const crypto = require("crypto");

const ZERO16 = Buffer.alloc(16);
const HEX32 = /^[0-9a-fA-F]{32}$/;

/* ───────────── AES و CMAC ───────────── */
function aesEcb(key, block) {
  const c = crypto.createCipheriv("aes-128-ecb", key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}
function aesCbc(key, iv, data, decrypt = false) {
  const c = decrypt ? crypto.createDecipheriv("aes-128-cbc", key, iv) : crypto.createCipheriv("aes-128-cbc", key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}
function shiftLeft(b) {
  const out = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) out[i] = ((b[i] << 1) & 0xff) | (i < 15 ? b[i + 1] >> 7 : 0);
  if (b[0] & 0x80) out[15] ^= 0x87;
  return out;
}
/** AES-CMAC (RFC 4493) */
function cmac(key, msg = Buffer.alloc(0)) {
  const L = aesEcb(key, ZERO16);
  const K1 = shiftLeft(L), K2 = shiftLeft(K1);
  const n = Math.max(1, Math.ceil(msg.length / 16));
  const complete = msg.length > 0 && msg.length % 16 === 0;
  const last = Buffer.alloc(16);
  msg.copy(last, 0, (n - 1) * 16);
  if (!complete) last[msg.length - (n - 1) * 16] = 0x80;
  const K = complete ? K1 : K2;
  for (let i = 0; i < 16; i++) last[i] ^= K[i];
  let x = Buffer.alloc(16);
  for (let i = 0; i < n - 1; i++) {
    const blk = msg.subarray(i * 16, i * 16 + 16);
    for (let j = 0; j < 16; j++) x[j] ^= blk[j];
    x = aesEcb(key, x);
  }
  for (let j = 0; j < 16; j++) x[j] ^= last[j];
  return aesEcb(key, x);
}
/** الاختصار المعتمد في NTAG 424: البايتات ذات الترتيب الفردي (1،3،…،15) */
const truncMac = (mac16) => Buffer.from([1, 3, 5, 7, 9, 11, 13, 15].map(i => mac16[i]));

/* ───────────── SUN / SDM ───────────── */
/** يفك picc_data: يعيد { uid (hex كبير), counter (رقم), ctrBytes } أو null */
function decryptPicc(metaKey, piccHex) {
  if (!HEX32.test(piccHex || "")) return null;
  const p = aesCbc(metaKey, ZERO16, Buffer.from(piccHex, "hex"), true);
  const tag = p[0];
  const uidMirror = (tag & 0x80) !== 0, ctrMirror = (tag & 0x40) !== 0, uidLen = tag & 0x0f;
  if (!uidMirror || !ctrMirror || uidLen !== 7) return null;
  const uid = p.subarray(1, 8);
  const ctrBytes = p.subarray(8, 11);
  return { uid: uid.toString("hex").toUpperCase(), uidBytes: Buffer.from(uid), ctrBytes: Buffer.from(ctrBytes), counter: ctrBytes.readUIntLE(0, 3) };
}
/** KSesSDMFileReadMAC = CMAC(K, 3CC3 0001 0080 || UID || SDMReadCtr) */
function sdmSessionMacKey(fileReadKey, uidBytes, ctrBytes) {
  const sv2 = Buffer.concat([Buffer.from("3CC300010080", "hex"), uidBytes, ctrBytes]);
  return cmac(fileReadKey, sv2);
}
/** SDMMAC المتوقع (8 بايت hex). macInput = البيانات بين SDMMACInputOffset و SDMMACOffset (فارغة في إعدادنا) */
function sdmMac(fileReadKey, uidBytes, ctrBytes, macInput = Buffer.alloc(0)) {
  return truncMac(cmac(sdmSessionMacKey(fileReadKey, uidBytes, ctrBytes), macInput)).toString("hex").toUpperCase();
}

/* ───────────── اشتقاق مفاتيح كل بطاقة ───────────── */
// الأرقام تطابق أرقام المفاتيح في البطاقة: 0 = إدارة التطبيق، 1 = SDMFileRead، 2 = SDMMetaRead
function diversify(masterKey, uidHex, keyNo) {
  const msg = Buffer.concat([Buffer.from([0x01, keyNo & 0xff]), Buffer.from(uidHex, "hex"), Buffer.from("ELNASR-NTAG424-v1", "ascii")]);
  return cmac(masterKey, msg);
}

/* ───────────── الإعداد ───────────── */
function keyFromEnv(name) {
  const v = String(process.env[name] || "").trim();
  return HEX32.test(v) ? Buffer.from(v, "hex") : null;
}
/** مجموعات المفاتيح المفعّلة بالترتيب — قد يعمل أكثر من وضع معاً أثناء الانتقال من التجربة للإنتاج */
function keySets() {
  const sets = [];
  const meta = keyFromEnv("NTAG_SDM_META_KEY"), master = keyFromEnv("NTAG_SDM_MASTER_KEY");
  if (meta && master) sets.push({ mode: "diversified", meta, fileKey: (uid) => diversify(master, uid, 1), adminKey: (uid) => diversify(master, uid, 0) });
  const shared = keyFromEnv("NTAG_SDM_SHARED_KEY");
  if (shared) sets.push({ mode: "shared", meta: shared, fileKey: () => shared, adminKey: () => shared });
  if (String(process.env.NTAG_SDM_TRIAL_ZERO || "").toLowerCase() === "true") {
    sets.push({ mode: "trial_zero", meta: ZERO16, fileKey: () => ZERO16, adminKey: () => ZERO16 });
  }
  return sets;
}
const enabled = () => keySets().length > 0;

/**
 * يتحقق من رسالة SUN. لا يلمس قاعدة البيانات — فحص العدّاد (منع إعادة الاستخدام) على المستدعي.
 * @returns {{ ok: true, uid, counter, mode } | { ok: false, reason: "sun_disabled"|"bad_format"|"bad_mac" }}
 */
function verifySun({ piccData, cmac: macHex } = {}) {
  const sets = keySets();
  if (!sets.length) return { ok: false, reason: "sun_disabled" };
  if (!HEX32.test(piccData || "") || !/^[0-9a-fA-F]{16}$/.test(macHex || "")) return { ok: false, reason: "bad_format" };
  const want = String(macHex).toUpperCase();
  for (const s of sets) {
    const p = decryptPicc(s.meta, piccData);
    if (!p) continue;
    const got = sdmMac(s.fileKey(p.uid), p.uidBytes, p.ctrBytes);
    if (crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
      return { ok: true, uid: p.uid, counter: p.counter, mode: s.mode };
    }
  }
  return { ok: false, reason: "bad_mac" };
}

/** يستخرج picc_data و cmac من رابط أو نص استعلام */
function parseSun(input) {
  if (!input) return null;
  if (typeof input === "object") {
    const piccData = input.picc_data || input.piccData || input.p;
    const mac = input.cmac || input.c;
    return piccData && mac ? { piccData: String(piccData), cmac: String(mac) } : null;
  }
  try {
    const u = new URL(String(input), "https://x.invalid");
    const piccData = u.searchParams.get("picc_data") || u.searchParams.get("p");
    const mac = u.searchParams.get("cmac") || u.searchParams.get("c");
    return piccData && mac ? { piccData, cmac: mac } : null;
  } catch { return null; }
}

/* ───────────── التهيئة (EV2 secure messaging) — تستخدمها أداة القارئ USB ───────────── */
const rotl = (b) => Buffer.concat([b.subarray(1), b.subarray(0, 1)]);
/** مفاتيح الجلسة بعد AuthenticateEV2First */
function ev2SessionKeys(key, rndA, rndB) {
  const mid = Buffer.alloc(6);
  for (let i = 0; i < 6; i++) mid[i] = rndA[2 + i] ^ rndB[i];
  const tail = Buffer.concat([rndA.subarray(0, 2), mid, rndB.subarray(6, 16), rndA.subarray(8, 16)]);
  const sv1 = Buffer.concat([Buffer.from("A55A00010080", "hex"), tail]);
  const sv2 = Buffer.concat([Buffer.from("5AA500010080", "hex"), tail]);
  return { enc: cmac(key, sv1), mac: cmac(key, sv2) };
}
const le16 = (n) => Buffer.from([n & 0xff, (n >> 8) & 0xff]);
function padM2(data) {
  const n = Math.floor(data.length / 16) * 16 + 16;
  const out = Buffer.alloc(n);
  data.copy(out); out[data.length] = 0x80;
  return out;
}
function unpadM2(data) {
  let i = data.length - 1;
  while (i >= 0 && data[i] === 0x00) i--;
  return data[i] === 0x80 ? data.subarray(0, i) : data;
}
/** يبني أمراً بنمط Full: تشفير البيانات + MAC. يعيد { apdu, verify(resp) } */
function ev2FullCommand(sess, cmd, header, data) {
  const ivc = aesEcb(sess.enc, Buffer.concat([Buffer.from("A55A", "hex"), sess.ti, le16(sess.ctr), Buffer.alloc(8)]));
  const enc = data && data.length ? aesCbc(sess.enc, ivc, padM2(data)) : Buffer.alloc(0);
  const macIn = Buffer.concat([Buffer.from([cmd]), le16(sess.ctr), sess.ti, header, enc]);
  const mac = truncMac(cmac(sess.mac, macIn));
  const body = Buffer.concat([header, enc, mac]);
  const apdu = Buffer.concat([Buffer.from([0x90, cmd, 0x00, 0x00, body.length]), body, Buffer.from([0x00])]);
  return {
    apdu,
    /** يتحقق من MAC الرد ويزيد العداد. resp = بيانات الرد بلا SW */
    verify(respData, sw2 = 0x00) {
      sess.ctr = (sess.ctr + 1) & 0xffff;
      if (respData.length < 8) return respData.length === 0;
      const encResp = respData.subarray(0, respData.length - 8), got = respData.subarray(respData.length - 8);
      const exp = truncMac(cmac(sess.mac, Buffer.concat([Buffer.from([sw2]), le16(sess.ctr), sess.ti, encResp])));
      return crypto.timingSafeEqual(exp, got);
    }
  };
}
/** CRC32 كما في ISO/IEC 13239 بلا عكس نهائي (JAMCRC)، بترتيب LSB أولاً */
function crc32nk(buf) {
  let c = 0xffffffff;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  const out = Buffer.alloc(4); out.writeUInt32LE(c >>> 0); return out;
}
function changeKeyData(keyNo, authKeyNo, newKey, oldKey, keyVer = 0x01) {
  if (keyNo === authKeyNo) return Buffer.concat([newKey, Buffer.from([keyVer])]);
  const x = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) x[i] = newKey[i] ^ oldKey[i];
  return Buffer.concat([x, Buffer.from([keyVer]), crc32nk(newKey)]);
}

/**
 * ملف NDEF برابط SUN وإعدادات SDM المطابقة.
 * baseUrl بلا https:// — مثل "example.edu/card.html"
 */
function ndefSunFile(baseUrl) {
  const host = String(baseUrl).replace(/^https?:\/\//i, "");
  const url = `${host}${host.includes("?") ? "&" : "?"}picc_data=${"0".repeat(32)}&cmac=${"0".repeat(16)}`;
  const uri = Buffer.concat([Buffer.from([0x04]), Buffer.from(url, "ascii")]); // 0x04 = https://
  if (uri.length > 250) throw new Error("الرابط طويل جداً لسجل NDEF قصير");
  const record = Buffer.concat([Buffer.from([0xd1, 0x01, uri.length, 0x55]), uri]);
  const file = Buffer.concat([Buffer.from([(record.length >> 8) & 0xff, record.length & 0xff]), record]);
  const urlStart = 2 + 4 + 1; // NLEN + رأس السجل + بادئة الرابط
  const piccOffset = urlStart + url.indexOf("picc_data=") + "picc_data=".length;
  const macOffset = urlStart + url.indexOf("cmac=") + "cmac=".length;
  return { file, piccOffset, macOffset, url: "https://" + url };
}
const le24 = (n) => Buffer.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);
/**
 * بيانات ChangeFileSettings لملف NDEF (02):
 *   القراءة حرة، الكتابة والتعديل بالمفتاح 0، SDM: مرآة UID+عداد مشفرة بالمفتاح 2، و MAC بالمفتاح 1.
 */
function sdmFileSettings({ piccOffset, macOffset }) {
  return Buffer.concat([
    Buffer.from([0x40]),            // FileOption: SDM مفعّل، الاتصال Plain
    Buffer.from([0x00, 0xe0]),      // AccessRights: RW=0 Change=0 | Read=E Write=0
    Buffer.from([0xc1]),            // SDMOptions: UID + ReadCtr + ASCII
    Buffer.from([0xf1, 0x21]),      // SDMAccessRights: RFU=F CtrRet=1 | MetaRead=2 FileRead=1
    le24(piccOffset),               // PICCDataOffset
    le24(macOffset),                // SDMMACInputOffset (= MACOffset: مدخل فارغ)
    le24(macOffset)                 // SDMMACOffset
  ]);
}

module.exports = {
  cmac, truncMac, aesEcb, aesCbc, decryptPicc, sdmSessionMacKey, sdmMac, diversify,
  keySets, enabled, verifySun, parseSun,
  rotl, ev2SessionKeys, ev2FullCommand, padM2, unpadM2, crc32nk, changeKeyData, ndefSunFile, sdmFileSettings
};
