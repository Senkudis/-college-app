/**
 * ntag424-web.js — تهيئة بطاقات NTAG 424 DNA من الهاتف (تطبيق أندرويد).
 *
 * الهاتف يعمل كـ"ماكينة" البطاقات بدل قارئ USB: إضافة NfcReader الأصلية ترسل
 * أوامر ISO 7816 للبطاقة (IsoDep)، وهذا الملف يبني الأوامر ويشفّرها.
 * الخطوات نفسها في tools/ntag424/provision.js، والتشفير منسوخ من
 * utils/ntag424.js بلا Node (AES-128 مكتوب هنا، متزامن، بلا WebCrypto).
 * الاختبار routes/ntag424-web.test.js يقارن كل دالة بنسخة الخادم بايتاً ببايت.
 *
 * الاستخدام:
 *   const r = await CBSNtag424.provision({ transceive, uid, keys:{k0,k1,k2}, url, onStep });
 *   transceive(Uint8Array apdu) → Promise<Uint8Array resp مع SW>
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CBSNtag424 = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ───────────── AES-128 ───────────── */
  const SBOX = new Uint8Array(256), INV = new Uint8Array(256);
  (function init() {
    let p = 1, q = 1;
    do {
      p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
      q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
      const x = (q ^ (q << 1 | q >> 7) ^ (q << 2 | q >> 6) ^ (q << 3 | q >> 5) ^ (q << 4 | q >> 4)) & 0xff;
      SBOX[p] = x ^ 0x63;
    } while (p !== 1);
    SBOX[0] = 0x63;
    for (let i = 0; i < 256; i++) INV[SBOX[i]] = i;
  })();
  const xt = (b) => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff;
  const mul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xt(a); b >>= 1; } return r; };

  function expandKey(key) {
    const w = new Uint8Array(176); w.set(key);
    let rcon = 1;
    for (let i = 16; i < 176; i += 4) {
      let t = w.slice(i - 4, i);
      if (i % 16 === 0) {
        t = new Uint8Array([SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]]);
        rcon = xt(rcon);
      }
      for (let j = 0; j < 4; j++) w[i + j] = w[i - 16 + j] ^ t[j];
    }
    return w;
  }
  function encBlock(w, inp) {
    const s = Uint8Array.from(inp);
    for (let i = 0; i < 16; i++) s[i] ^= w[i];
    for (let r = 1; r <= 10; r++) {
      for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
      // ShiftRows (عمودي: البايت i في الصف i%4)
      const t = Uint8Array.from(s);
      for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) s[c * 4 + row] = t[((c + row) % 4) * 4 + row];
      if (r < 10) for (let c = 0; c < 4; c++) {
        const a = s.slice(c * 4, c * 4 + 4);
        s[c * 4] = xt(a[0]) ^ xt(a[1]) ^ a[1] ^ a[2] ^ a[3];
        s[c * 4 + 1] = a[0] ^ xt(a[1]) ^ xt(a[2]) ^ a[2] ^ a[3];
        s[c * 4 + 2] = a[0] ^ a[1] ^ xt(a[2]) ^ xt(a[3]) ^ a[3];
        s[c * 4 + 3] = xt(a[0]) ^ a[0] ^ a[1] ^ a[2] ^ xt(a[3]);
      }
      for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i];
    }
    return s;
  }
  function decBlock(w, inp) {
    const s = Uint8Array.from(inp);
    for (let i = 0; i < 16; i++) s[i] ^= w[160 + i];
    for (let r = 9; r >= 0; r--) {
      const t = Uint8Array.from(s);
      for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) s[((c + row) % 4) * 4 + row] = t[c * 4 + row];
      for (let i = 0; i < 16; i++) s[i] = INV[s[i]];
      for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i];
      if (r > 0) for (let c = 0; c < 4; c++) {
        const a = s.slice(c * 4, c * 4 + 4);
        s[c * 4] = mul(a[0], 14) ^ mul(a[1], 11) ^ mul(a[2], 13) ^ mul(a[3], 9);
        s[c * 4 + 1] = mul(a[0], 9) ^ mul(a[1], 14) ^ mul(a[2], 11) ^ mul(a[3], 13);
        s[c * 4 + 2] = mul(a[0], 13) ^ mul(a[1], 9) ^ mul(a[2], 14) ^ mul(a[3], 11);
        s[c * 4 + 3] = mul(a[0], 11) ^ mul(a[1], 13) ^ mul(a[2], 9) ^ mul(a[3], 14);
      }
    }
    return s;
  }

  /* ───────────── أدوات البايتات ───────────── */
  const u8 = (x) => x instanceof Uint8Array ? x : Uint8Array.from(x);
  const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
  const fromHex = (h) => { const s = String(h).replace(/\s+/g, ''); if (!/^([0-9a-fA-F]{2})*$/.test(s)) throw new Error('hex غير صالح'); return Uint8Array.from(s.match(/../g) || [], (b) => parseInt(b, 16)); };
  const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  const ascii = (s) => Uint8Array.from(String(s), (c) => { const n = c.charCodeAt(0); if (n > 0x7e) throw new Error('الرابط يحتوي حروفاً غير ASCII'); return n; });
  const eq = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
  const ZERO16 = new Uint8Array(16);

  function aesEcb(key, block) { return encBlock(expandKey(u8(key)), u8(block)); }
  function aesCbc(key, iv, data, decrypt = false) {
    data = u8(data);
    if (data.length % 16) throw new Error('طول البيانات ليس مضاعفاً لـ16');
    const w = expandKey(u8(key)); const out = new Uint8Array(data.length); let prev = Uint8Array.from(iv);
    for (let o = 0; o < data.length; o += 16) {
      const blk = data.subarray(o, o + 16);
      if (decrypt) { const p = decBlock(w, blk); for (let i = 0; i < 16; i++) out[o + i] = p[i] ^ prev[i]; prev = Uint8Array.from(blk); }
      else { const x = new Uint8Array(16); for (let i = 0; i < 16; i++) x[i] = blk[i] ^ prev[i]; prev = encBlock(w, x); out.set(prev, o); }
    }
    return out;
  }
  function shiftLeft(b) {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = ((b[i] << 1) & 0xff) | (i < 15 ? b[i + 1] >> 7 : 0);
    if (b[0] & 0x80) out[15] ^= 0x87;
    return out;
  }
  function cmac(key, msg = new Uint8Array(0)) {
    key = u8(key); msg = u8(msg);
    const w = expandKey(key);
    const L = encBlock(w, ZERO16); const K1 = shiftLeft(L), K2 = shiftLeft(K1);
    const n = Math.max(1, Math.ceil(msg.length / 16));
    const complete = msg.length > 0 && msg.length % 16 === 0;
    const last = new Uint8Array(16); last.set(msg.subarray((n - 1) * 16));
    if (!complete) last[msg.length - (n - 1) * 16] = 0x80;
    const K = complete ? K1 : K2;
    for (let i = 0; i < 16; i++) last[i] ^= K[i];
    let x = new Uint8Array(16);
    for (let i = 0; i < n - 1; i++) { for (let j = 0; j < 16; j++) x[j] ^= msg[i * 16 + j]; x = encBlock(w, x); }
    for (let j = 0; j < 16; j++) x[j] ^= last[j];
    return encBlock(w, x);
  }
  const truncMac = (m) => Uint8Array.from([1, 3, 5, 7, 9, 11, 13, 15], (i) => m[i]);

  /* ───────────── EV2 ───────────── */
  const rotl = (b) => cat(b.subarray(1), b.subarray(0, 1));
  function ev2SessionKeys(key, rndA, rndB) {
    const mid = new Uint8Array(6);
    for (let i = 0; i < 6; i++) mid[i] = rndA[2 + i] ^ rndB[i];
    const tail = cat(rndA.subarray(0, 2), mid, rndB.subarray(6, 16), rndA.subarray(8, 16));
    return { enc: cmac(key, cat(fromHex('A55A00010080'), tail)), mac: cmac(key, cat(fromHex('5AA500010080'), tail)) };
  }
  const le16 = (n) => Uint8Array.from([n & 0xff, (n >> 8) & 0xff]);
  const le24 = (n) => Uint8Array.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);
  function padM2(d) { const o = new Uint8Array(Math.floor(d.length / 16) * 16 + 16); o.set(d); o[d.length] = 0x80; return o; }
  function ev2FullCommand(sess, cmd, header, data) {
    header = u8(header);
    const ivc = aesEcb(sess.enc, cat(fromHex('A55A'), sess.ti, le16(sess.ctr), new Uint8Array(8)));
    const enc = data && data.length ? aesCbc(sess.enc, ivc, padM2(u8(data))) : new Uint8Array(0);
    const mac = truncMac(cmac(sess.mac, cat(Uint8Array.of(cmd), le16(sess.ctr), sess.ti, header, enc)));
    const body = cat(header, enc, mac);
    return {
      apdu: cat(Uint8Array.of(0x90, cmd, 0x00, 0x00, body.length), body, Uint8Array.of(0x00)),
      verify(respData, sw2 = 0x00) {
        sess.ctr = (sess.ctr + 1) & 0xffff;
        if (respData.length < 8) return respData.length === 0;
        const encResp = respData.subarray(0, respData.length - 8), got = respData.subarray(respData.length - 8);
        return eq(truncMac(cmac(sess.mac, cat(Uint8Array.of(sw2), le16(sess.ctr), sess.ti, encResp))), got);
      }
    };
  }
  function crc32nk(buf) {
    let c = 0xffffffff;
    for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    c >>>= 0; return Uint8Array.of(c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff);
  }
  function changeKeyData(keyNo, authKeyNo, newKey, oldKey, keyVer = 0x01) {
    if (keyNo === authKeyNo) return cat(newKey, Uint8Array.of(keyVer));
    const x = new Uint8Array(16); for (let i = 0; i < 16; i++) x[i] = newKey[i] ^ oldKey[i];
    return cat(x, Uint8Array.of(keyVer), crc32nk(newKey));
  }
  function ndefSunFile(baseUrl) {
    const host = String(baseUrl).replace(/^https?:\/\//i, '');
    const url = `${host}${host.includes('?') ? '&' : '?'}picc_data=${'0'.repeat(32)}&cmac=${'0'.repeat(16)}`;
    const uri = cat(Uint8Array.of(0x04), ascii(url));
    if (uri.length > 250) throw new Error('الرابط طويل جداً لسجل NDEF قصير');
    const record = cat(Uint8Array.of(0xd1, 0x01, uri.length, 0x55), uri);
    const file = cat(Uint8Array.of((record.length >> 8) & 0xff, record.length & 0xff), record);
    const urlStart = 7;
    return { file, piccOffset: urlStart + url.indexOf('picc_data=') + 10, macOffset: urlStart + url.indexOf('cmac=') + 5, url: 'https://' + url };
  }
  function sdmFileSettings({ piccOffset, macOffset }) {
    return cat(Uint8Array.of(0x40, 0x00, 0xe0, 0xc1, 0xf1, 0x21), le24(piccOffset), le24(macOffset), le24(macOffset));
  }

  /* ───────────── التهيئة على البطاقة ───────────── */
  const SW_TEXT = {
    0x6982: 'البطاقة مهيأة من قبل أو محمية (الكتابة تحتاج مفتاحها)',
    0x91ae: 'المفتاح غير صحيح: البطاقة مهيأة من قبل بمفاتيح أخرى',
    0x919d: 'العملية غير مسموحة: البطاقة مهيأة من قبل',
    0x911e: 'رد غير صالح من البطاقة (خطأ تشفير)',
    0x91ca: 'انقطع الاتصال بالبطاقة أثناء أمر',
    0x6a82: 'ليست بطاقة NTAG 424 (لم يُعثر على التطبيق)'
  };
  function cardError(label, s) {
    const e = new Error(`${label}: ${SW_TEXT[s] || 'رد البطاقة ' + s.toString(16).toUpperCase()}`);
    e.sw = s; e.alreadyProvisioned = s === 0x6982 || s === 0x91ae || s === 0x919d;
    return e;
  }

  /**
   * يهيئ بطاقة جديدة (مفاتيح المصنع): رابط SUN، تفعيل SDM، تغيير المفاتيح 1 و2 ثم 0.
   * لا يحفظ أي مفتاح، ويصفّر نسخه في الذاكرة عند الانتهاء.
   */
  async function provision({ transceive, keys, url, onStep = () => {}, random = defaultRandom }) {
    const tx = async (apdu, label, ok = [0x9000, 0x9100]) => {
      const r = u8(await transceive(apdu));
      if (r.length < 2) throw new Error(`${label}: لا رد من البطاقة`);
      const s = (r[r.length - 2] << 8) | r[r.length - 1];
      if (!ok.includes(s)) throw cardError(label, s);
      return r;
    };
    const k0 = fromHex(keys.k0), k1 = fromHex(keys.k1), k2 = fromHex(keys.k2);
    const zero = new Uint8Array(16);
    try {
      const nd = ndefSunFile(url);
      const selApp = fromHex('00A4040C07D276000085010100'), selNdef = fromHex('00A4000C02E10400');

      /* AuthenticateEV2First. probe=true: مفتاح خاطئ يعيد null بدل الخطأ (لفحص أي المفاتيح ما زال للمصنع).
         أي رد خاطئ يلغي المصادقة في البطاقة، فالجلسة الأخيرة هي التي تُستعمل. */
      const authenticate = async (keyNo, key, probe = false) => {
        const r1 = await tx(Uint8Array.of(0x90, 0x71, 0x00, 0x00, 0x02, keyNo, 0x00, 0x00), 'المصادقة (1)', [0x91af]);
        const rndB = aesCbc(key, ZERO16, r1.subarray(0, 16), true);
        const rndA = random(16);
        const part2 = aesCbc(key, ZERO16, cat(rndA, rotl(rndB)));
        let r2;
        try {
          r2 = await tx(cat(Uint8Array.of(0x90, 0xaf, 0x00, 0x00, 0x20), part2, Uint8Array.of(0x00)), 'المصادقة (2)', [0x9100]);
        } catch (e) { if (probe && e.sw === 0x91ae) return null; throw e; }
        const d = aesCbc(key, ZERO16, r2.subarray(0, 32), true);
        if (!eq(d.subarray(4, 20), rotl(rndA))) throw new Error('فشل التحقق من رد البطاقة أثناء المصادقة');
        return { ...ev2SessionKeys(key, rndA, rndB), ti: d.slice(0, 4), ctr: 0 };
      };

      onStep(1, 'كتابة رابط البطاقة');
      await tx(selApp, 'اختيار التطبيق');
      await tx(selNdef, 'اختيار ملف NDEF');
      let resume = false;
      try {
        for (let off = 0; off < nd.file.length; off += 48) {
          const chunk = nd.file.subarray(off, off + 48);
          await tx(cat(Uint8Array.of(0x00, 0xd6, (off >> 8) & 0xff, off & 0xff, chunk.length), chunk), 'كتابة الرابط');
        }
      } catch (e) {
        // الكتابة مقفلة: إما بطاقة مهيأة كاملة، أو تهيئة سابقة انقطعت بعد تفعيل SDM
        if (e.sw !== 0x6982) throw e;
        resume = true;
      }

      onStep(2, 'المصادقة بمفتاح المصنع');
      let need1 = true, need2 = true;
      if (resume) {
        // المفتاح 0 يتغير آخراً: إن لم يعد مفتاح المصنع فالبطاقة مهيأة كاملة
        if (!(await authenticate(0, zero, true))) throw cardError('المصادقة', 0x91ae);
        need1 = Boolean(await authenticate(1, zero, true));
        need2 = Boolean(await authenticate(2, zero, true));
      }
      const sess = await authenticate(0, zero);

      const full = async (cmd, header, data, label, expectMac = true) => {
        const c = ev2FullCommand(sess, cmd, Uint8Array.of(header), data);
        const resp = await tx(c.apdu, label);
        const body = resp.subarray(0, resp.length - 2);
        if (expectMac && !c.verify(body, 0x00)) throw new Error(`${label}: توقيع رد البطاقة غير صحيح`);
        if (!expectMac) sess.ctr++;
      };
      onStep(3, 'تفعيل الرابط المتغير (SDM)');
      await full(0x5f, 0x02, sdmFileSettings(nd), 'إعدادات الملف');
      onStep(4, 'تغيير مفاتيح البطاقة');
      if (need1) await full(0xc4, 0x01, changeKeyData(1, 0, k1, zero), 'تغيير المفتاح 1');
      if (need2) await full(0xc4, 0x02, changeKeyData(2, 0, k2, zero), 'تغيير المفتاح 2');
      await full(0xc4, 0x00, changeKeyData(0, 0, k0, zero), 'تغيير المفتاح 0', false);

      onStep(5, 'قراءة الرابط من البطاقة');
      await tx(selApp, 'اختيار التطبيق');
      await tx(selNdef, 'اختيار ملف NDEF');
      const head = await tx(fromHex('00B0000002'), 'قراءة الطول');
      const len = (head[0] << 8) | head[1];
      const body = await tx(Uint8Array.of(0x00, 0xb0, 0x00, 0x02, Math.min(len, 250)), 'قراءة الرابط');
      const rec = body.subarray(0, body.length - 2);
      const prefix = rec[4] === 0x04 ? 'https://' : rec[4] === 0x03 ? 'http://' : '';
      return { url: prefix + String.fromCharCode(...rec.subarray(5)), resumed: resume };
    } finally {
      k0.fill(0); k1.fill(0); k2.fill(0);
    }
  }
  function defaultRandom(n) {
    const b = new Uint8Array(n);
    (globalThis.crypto || require('crypto').webcrypto).getRandomValues(b);
    return b;
  }

  return { aesEcb, aesCbc, cmac, truncMac, rotl, ev2SessionKeys, ev2FullCommand, crc32nk, changeKeyData, ndefSunFile, sdmFileSettings, provision, fromHex, toHex };
});
