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

  function decodeText(record) {
    try {
      if (record.recordType !== 'text') return null;
      const dec = new TextDecoder(record.encoding || 'utf-8');
      return dec.decode(record.data).trim();
    } catch { return null; }
  }

  async function start(onTag, onError) {
    await stop();
    const plugin = native();
    if (plugin) {
      const handle = await plugin.addListener('tag', (t) => {
        const token = t.ndefText && /^NC1\./.test(t.ndefText) ? t.ndefText : null;
        onTag({ uid: normalizeUid(t.uid), token, raw: t });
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
        let token = null;
        for (const rec of event.message?.records || []) {
          const txt = decodeText(rec);
          if (txt && /^NC1\./.test(txt)) { token = txt; break; }
        }
        onTag({ uid: normalizeUid(event.serialNumber), token });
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

  /* ───── صوت قصير واهتزاز للنتيجة (بلا ملفات صوتية) ───── */
  let audioCtx = null;
  function feedback(ok) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = ok ? 1046 : 220;
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + (ok ? 0.15 : 0.35));
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + (ok ? 0.16 : 0.36));
    } catch { /* الصوت اختياري */ }
    try { navigator.vibrate && navigator.vibrate(ok ? 40 : [80, 60, 80]); } catch { /* ignore */ }
  }

  /* هل الميزة مفعّلة على الخادم؟ (CBS.nfcEnabled في app.js) */
  const serverEnabled = (opts) => typeof CBS !== 'undefined' && typeof CBS.nfcEnabled === 'function' ? CBS.nfcEnabled(opts) : Promise.resolve(false);

  window.CBSNfc = { detect, start, stop, openSettings, normalizeUid, feedback, isIOS, serverEnabled };
})();
