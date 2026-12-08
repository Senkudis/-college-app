/**
 * بطاقة NTAG 424 DNA محاكاة (مبنية بتشفير الخادم utils/ntag424.js) لاختبار التهيئة دون بطاقة حقيقية.
 * تستعملها routes/ntag424-web.test.js. تعيد ضبط المصادقة عند أي خطأ كالبطاقة الحقيقية.
 */
const crypto = require("crypto");
const ntag = require("../utils/ntag424");

function simulatedCard(uidHex) {
  const uid = Buffer.from(uidHex, "hex");
  const keys = [0, 1, 2, 3, 4].map(() => Buffer.alloc(16));
  const file = Buffer.alloc(256);
  let sdm = null, auth = null, pending = null, readCtr = 0, selected = null;
  const ok = (data = Buffer.alloc(0), sw = 0x9000) => Buffer.concat([data, Buffer.from([sw >> 8, sw & 0xff])]);
  const le16 = (n) => Buffer.from([n & 0xff, (n >> 8) & 0xff]);
  const unpad = (d) => { let i = d.length - 1; while (i >= 0 && d[i] === 0) i--; return d.subarray(0, i); };

  function mirror() {
    readCtr++;
    const ctr = Buffer.from([readCtr & 0xff, (readCtr >> 8) & 0xff, (readCtr >> 16) & 0xff]);
    const plain = Buffer.concat([Buffer.from([0xc7]), uid, ctr, crypto.randomBytes(5)]);
    const picc = ntag.aesCbc(keys[2], Buffer.alloc(16), plain).toString("hex").toUpperCase();
    const mac = ntag.sdmMac(keys[1], uid, ctr);
    const out = Buffer.from(file);
    out.write(picc, sdm.picc, "ascii"); out.write(mac, sdm.mac, "ascii");
    return out;
  }

  return {
    keys, get sdm() { return sdm; },
    async transceive(apduU8) {
      const a = Buffer.from(apduU8);
      const hex = a.toString("hex").toUpperCase();
      if (hex === "00A4040C07D276000085010100") { selected = "app"; auth = null; return ok(); }
      if (hex === "00A4000C02E10400") { selected = "ndef"; return ok(); }
      if (a[0] === 0x00 && a[1] === 0xd6) {
        if (selected !== "ndef") return ok(Buffer.alloc(0), 0x6a82);
        if (sdm) return ok(Buffer.alloc(0), 0x6982); // الكتابة صارت بالمفتاح 0
        const off = (a[2] << 8) | a[3]; a.subarray(5, 5 + a[4]).copy(file, off); return ok();
      }
      if (a[0] === 0x00 && a[1] === 0xb0) {
        const off = (a[2] << 8) | a[3], le = a[4];
        const src = sdm && off >= 2 ? mirror() : file;
        return ok(src.subarray(off, off + le));
      }
      if (a[0] === 0x90 && a[1] === 0x71) {
        auth = null;
        const kn = a[5]; const rndB = crypto.randomBytes(16);
        pending = { kn, rndB };
        return ok(ntag.aesCbc(keys[kn], Buffer.alloc(16), rndB), 0x91af);
      }
      if (a[0] === 0x90 && a[1] === 0xaf && pending) {
        const k = keys[pending.kn];
        const d = ntag.aesCbc(k, Buffer.alloc(16), a.subarray(5, 37), true);
        const rndA = d.subarray(0, 16);
        if (!d.subarray(16).equals(ntag.rotl(pending.rndB))) { pending = null; auth = null; return ok(Buffer.alloc(0), 0x91ae); }
        const ti = crypto.randomBytes(4);
        const resp = ntag.aesCbc(k, Buffer.alloc(16), Buffer.concat([ti, ntag.rotl(rndA), Buffer.alloc(12)]));
        auth = { ...ntag.ev2SessionKeys(k, rndA, pending.rndB), ti, ctr: 0, kn: pending.kn };
        pending = null;
        return ok(resp, 0x9100);
      }
      if (a[0] === 0x90 && (a[1] === 0x5f || a[1] === 0xc4)) {
        if (!auth) return ok(Buffer.alloc(0), 0x91ae);
        const cmd = a[1], body = a.subarray(5, 5 + a[4]);
        const header = body.subarray(0, 1), enc = body.subarray(1, body.length - 8), mac = body.subarray(body.length - 8);
        const exp = ntag.truncMac(ntag.cmac(auth.mac, Buffer.concat([Buffer.from([cmd]), le16(auth.ctr), auth.ti, header, enc])));
        if (!exp.equals(mac)) { auth = null; return ok(Buffer.alloc(0), 0x911e); }
        const ivc = ntag.aesEcb(auth.enc, Buffer.concat([Buffer.from("A55A", "hex"), auth.ti, le16(auth.ctr), Buffer.alloc(8)]));
        const data = unpad(ntag.aesCbc(auth.enc, ivc, enc, true));
        if (cmd === 0x5f) {
          const rd = (o) => data[o] | (data[o + 1] << 8) | (data[o + 2] << 16);
          sdm = { picc: rd(6), mac: rd(12) };
        } else {
          const kn = header[0];
          if (kn === auth.kn) { data.subarray(0, 16).copy(keys[kn]); auth = null; return ok(Buffer.alloc(0), 0x9100); }
          const nk = Buffer.alloc(16); for (let i = 0; i < 16; i++) nk[i] = data[i] ^ keys[kn][i];
          if (!ntag.crc32nk(nk).equals(data.subarray(17, 21))) { auth = null; return ok(Buffer.alloc(0), 0x911e); }
          nk.copy(keys[kn]);
        }
        auth.ctr = (auth.ctr + 1) & 0xffff;
        const rmac = ntag.truncMac(ntag.cmac(auth.mac, Buffer.concat([Buffer.from([0x00]), le16(auth.ctr), auth.ti])));
        return ok(rmac, 0x9100);
      }
      return ok(Buffer.alloc(0), 0x6d00);
    }
  };
}

module.exports = { simulatedCard };
