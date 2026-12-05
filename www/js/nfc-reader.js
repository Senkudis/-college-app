/**
 * nfc-reader.js — طبقة قراءة بطاقات NFC الموحّدة للحضور بالبطاقة (تجريبي).
 *
 * تختار الطريقة المتاحة تلقائياً:
 *   1) native  — إضافة NfcReader في تطبيق أندرويد: تقرأ معرّف أي بطاقة
 *                (ومنها Mifare Classic الحالية) وسجل NDEF الموقّع إن وُجد.
 *   2) webnfc  — Chrome على أندرويد (موقع، لا التطبيق): بطاقات NDEF فقط.
 *   3) none    — آيفون أو متصفح بلا NFC: الصفحة تعرض بديل QR.
 *
 * الاستخدام:
 *   const info = await CBSNfc.detect();            // { mode, ready, reason }
 *   await CBSNfc.start(tag => {...}, err => {...}); // tag: { uid, token }
 *   await CBSNfc.stop();
 */
(function () {
  'use strict';

  const native = () => {
    const cap = window.Capacitor;
    if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
    if (typeof cap.getPlatform === 'function' && cap.getPlatform() !== 'android') return null;
    return (cap.Plugins && cap.Plugins.NfcReader) || null;
  };

  const REASONS = {
    ios: 'الآيفون لا يقرأ بطاقات الجامعة الحالية (Mifare Classic). استخدم الحضور بالـQR.',
    noNfc: 'هذا الجهاز لا يدعم NFC. استخدم الحضور بالـQR.',
    disabled: 'خاصية NFC مطفأة. فعّلها من إعدادات الهاتف ثم أعد المحاولة.',
    browser: 'المتصفح لا يدعم قراءة البطاقات. افتح المنصة من تطبيق أندرويد، أو استخدم الحضور بالـQR.',
    webClassic: 'متصفح Chrome يقرأ بطاقات NDEF فقط، وبطاقات الجامعة الحالية قد لا تُقرأ. التطبيق أدق.'
  };

  let active = null; // { mode, stop: fn }

  function isIOS() {
    const cap = window.Capacitor;
    if (cap && typeof cap.getPlatform === 'function' && cap.getPlatform() === 'ios') return true;
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  async function detect() {
    const plugin = native();
    if (plugin) {
      try {
        const r = await plugin.isAvailable();
        if (!r.supported) return { mode: 'none', ready: false, reason: REASONS.noNfc };
        if (!r.enabled) return { mode: 'native', ready: false, reason: REASONS.disabled, canOpenSettings: true };
        return { mode: 'native', ready: true };
      } catch {
        return { mode: 'none', ready: false, reason: REASONS.noNfc };
      }
    }
    if (isIOS()) return { mode: 'none', ready: false, reason: REASONS.ios };
    if ('NDEFReader' in window && window.isSecureContext) {
      return { mode: 'webnfc', ready: true, note: REASONS.webClassic };
    }
    return { mode: 'none', ready: false, reason: REASONS.browser };
  }

  function normalizeUid(raw) {
    const hex = String(raw || '').replace(/[\s:\-]/g, '').toUpperCase();
    return /^[0-9A-F]{8}$|^[0-9A-F]{14}$|^[0-9A-F]{20}$/.test(hex) ? hex : null;
  }

  // رابط NTAG 424 SUN: picc_data + cmac يتغيران مع كل لمسة — الخادم يتحقق منهما
  function sunFrom(url) {
    try {
      const u = new URL(String(url || ''));
      const p = u.searchParams.get('picc_data'), c = u.searchParams.get('cmac');
      return p && c && /^[0-9a-fA-F]{32}$/.test(p) && /^[0-9a-fA-F]{16}$/.test(c) ? { picc_data: p, cmac: c } : null;
    } catch { return null; }
  }
  function decodeUrl(record) {
    try {
      if (record.recordType !== 'url' && record.recordType !== 'absolute-url') return null;
      return new TextDecoder().decode(record.data).trim();
    } catch { return null; }
  }

  function decodeText(record) {
    try {
      if (record.recordType !== 'text') return null;
      const dec = new TextDecoder(record.encoding || 'utf-8');
      return dec.decode(record.data).trim();
    } catch { return null; }
  }

  async function start(onTagRaw, onError) {
    await stop();
    unlock();
    lastTag = { key: '', at: 0 };
    // كل قراءة: تجاهل التكرار، ثم نقرة واهتزاز فوريان، ثم تسليمها للصفحة
    const onTag = (tag) => {
      if (!fresh(tag)) return;
      if (tag.uid || tag.token || tag.sun) tap();
      onTagRaw(tag);
    };
    const plugin = native();
    if (plugin) {
      const handle = await plugin.addListener('tag', (t) => {
        const token = t.ndefText && /^NC1\./.test(t.ndefText) ? t.ndefText : null;
        onTag({ uid: normalizeUid(t.uid), token, sun: sunFrom(t.ndefUri), raw: t });
      });
      try {
        await plugin.startScan();
      } catch (e) {
        try { await handle.remove(); } catch { /* ignore */ }
        throw new Error(e?.code === 'DISABLED' ? REASONS.disabled : (e?.message || REASONS.noNfc));
      }
      active = {
        mode: 'native',
        stop: async () => { try { await plugin.stopScan(); } catch { /* ignore */ } try { await handle.remove(); } catch { /* ignore */ } }
      };
      return 'native';
    }

    if ('NDEFReader' in window) {
      const ctrl = new AbortController();
      const reader = new window.NDEFReader();
      reader.onreading = (event) => {
        let token = null, sun = null;
        for (const rec of event.message?.records || []) {
          sun = sun || sunFrom(decodeUrl(rec));
          const txt = decodeText(rec);
          if (txt && /^NC1\./.test(txt)) { token = txt; break; }
        }
        onTag({ uid: normalizeUid(event.serialNumber), token, sun });
      };
      reader.onreadingerror = () => onError && onError(new Error('تعذّرت قراءة البطاقة — قد لا يدعمها المتصفح. جرّب التطبيق أو QR.'));
      // يجب أن يُستدعى بعد ضغطة المستخدم (يطلب الإذن أول مرة)
      await reader.scan({ signal: ctrl.signal });
      active = { mode: 'webnfc', stop: async () => ctrl.abort() };
      return 'webnfc';
    }
    throw new Error(isIOS() ? REASONS.ios : REASONS.browser);
  }

  async function stop() {
    if (!active) return;
    const a = active; active = null;
    await a.stop();
  }

  async function openSettings() {
    const plugin = native();
    if (plugin) { try { await plugin.openSettings(); } catch { /* ignore */ } }
  }

  /* ───── الصوت والاهتزاز (بلا ملفات صوتية) ─────
     1) tap()       لحظة اكتشاف البطاقة، قبل رد الخادم: نقرة خفيفة واهتزاز قصير
                    حتى يعرف الطالب فوراً أن الهاتف قرأ بطاقته.
     2) feedback()  النتيجة: نغمتان صاعدتان للقبول، نغمة واحدة للمكرر، نغمتان هابطتان للرفض.
     المتصفح لا يسمح بالصوت قبل أول لمسة للشاشة، فنفتح سياق الصوت عند أول لمسة
     (زر «بدء المسح» أو «تشغيل البوابة»). المستخدم يكتم الصوت من setSound(false). */
  let audioCtx = null;
  const SOUND_KEY = 'cbs_nfc_sound';
  const soundOn = () => { try { return localStorage.getItem(SOUND_KEY) !== '0'; } catch { return true; } };
  function setSound(on) { try { localStorage.setItem(SOUND_KEY, on ? '1' : '0'); } catch { /* ignore */ } if (on) unlock(); }

  function unlock() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    } catch { /* بلا صوت */ }
  }
  ['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, unlock, { capture: true, passive: true }));

  function tone(freq, start, dur, vol, type) {
    const t0 = audioCtx.currentTime + start;
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = type || 'sine';
    o.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(audioCtx.destination);
    o.start(t0); o.stop(t0 + dur + 0.02);
  }
  function play(notes) {
    if (!soundOn()) return;
    try {
      unlock();
      if (!audioCtx || audioCtx.state !== 'running') return;
      notes.forEach(n => tone(n[0], n[1], n[2], n[3], n[4]));
    } catch { /* الصوت اختياري */ }
  }
  function buzz(pattern) { try { navigator.vibrate && navigator.vibrate(pattern); } catch { /* ignore */ } }

  function tap() {
    buzz(18);
    play([[1760, 0, 0.045, 0.05, 'triangle']]);
  }

  // result: 'ok' | 'dup' | 'bad' (أو true/false للتوافق مع الصفحات القديمة)
  function feedback(result) {
    const r = result === true ? 'ok' : result === false ? 'bad' : result;
    if (r === 'ok') { buzz(35); play([[880, 0, 0.09, 0.08], [1318, 0.085, 0.14, 0.08]]); }
    else if (r === 'dup') { buzz([20, 50, 20]); play([[988, 0, 0.12, 0.06]]); }
    else { buzz([70, 50, 70]); play([[392, 0, 0.13, 0.07, 'triangle'], [262, 0.14, 0.2, 0.07, 'triangle']]); }
  }

  /* نفس البطاقة تُقرأ أكثر من مرة إذا بقيت قريبة من الهاتف: نتجاهل التكرار خلال ثانيتين */
  let lastTag = { key: '', at: 0 };
  function fresh(tag) {
    const key = tag.token || tag.uid || '';
    const now = Date.now();
    if (key && key === lastTag.key && now - lastTag.at < 2000) { lastTag.at = now; return false; }
    lastTag = { key, at: now };
    return true;
  }

  /* هل الميزة مفعّلة على الخادم؟ (CBS.nfcEnabled في app.js) */
  const serverEnabled = (opts) => typeof CBS !== 'undefined' && typeof CBS.nfcEnabled === 'function' ? CBS.nfcEnabled(opts) : Promise.resolve(false);

  window.CBSNfc = { detect, start, stop, openSettings, normalizeUid, feedback, tap, unlock, soundOn, setSound, isIOS, serverEnabled };
})();
