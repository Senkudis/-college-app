/**
 * shared.js — دوال مشتركة بين تطبيق CBS وصفحات الاستقبال العامة.
 *
 * سبب وجود هذا الملف: `welcome.html` صفحة عامة مستقلة لا تحمّل `app.js`
 * (بتصميم مقصود: هويتها البصرية مختلفة ولا تحتاج المصادقة ولا شريط التنقل).
 * فكانت تحتفظ بنسختها الخاصة من دالة الهروب وبناء الرابط العام — ونسختاها
 * تباعدتا فعلياً: بقيت الصفحة بلا أي هروب لفترة، وشاركت روابط بـ localhost.
 *
 * لذلك: التعريف الوحيد هنا، ويحمّله الطرفان.
 * ملاحظة: يجب تحميل هذا الملف **قبل** app.js — يفرض ذلك فحصٌ في
 * scripts/check-ui.js فلا يمكن نسيانه في صفحة جديدة.
 */
(function (global) {
  'use strict';

  var PUBLIC_BASE_URL = 'https://elnasrcsit.website';

  var HTML_ESCAPES = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  };

  /** يهرّب نصاً قبل إدراجه في HTML. آمن مع null/undefined/الأرقام. */
  function escapeHTML(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>"']/g, function (c) { return HTML_ESCAPES[c]; });
  }

  /**
   * النطاق العام لأي رابط يخرج من الجهاز (مشاركة، رسائل واتساب، دعوات).
   * داخل تطبيق Capacitor يكون location.origin هو "http://localhost"، فأي
   * رابط مبني عليه لا يفتح عند أي شخص آخر.
   */
  function publicBaseUrl() {
    var host = global.location ? (global.location.hostname || '') : '';
    var origin = global.location ? (global.location.origin || '') : '';
    var isNative = !!(global.Capacitor && global.Capacitor.isNativePlatform && global.Capacitor.isNativePlatform());

    if (isNative || !host || host === 'localhost' || host === '127.0.0.1'
        || origin === 'null' || (global.location && global.location.protocol === 'file:')) {
      return PUBLIC_BASE_URL;
    }
    return origin;
  }

  function initNetworkListener() {
    if (!global.addEventListener || typeof document === 'undefined') return;
    global.addEventListener('offline', function () {
      var banner = document.getElementById('cbs-offline-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'cbs-offline-banner';
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#b91c1c;color:#fff;text-align:center;padding:6px 12px;font-size:0.8rem;font-weight:700;z-index:99999;box-shadow:0 4px 12px rgba(0,0,0,0.2);';
        banner.innerHTML = '<i class="ri-wifi-off-line"></i> انقطع الاتصال بالإنترنت — التصفح المحلي مفعل';
        if (document.body) document.body.appendChild(banner);
      } else {
        banner.style.background = '#ef4444';
        banner.innerHTML = '<i class="ri-wifi-off-line"></i> انقطع الاتصال بالإنترنت — التصفح المحلي مفعل';
        banner.style.display = 'block';
      }
    });

    global.addEventListener('online', function () {
      var banner = document.getElementById('cbs-offline-banner');
      if (banner) {
        banner.style.background = '#10b981';
        banner.innerHTML = '<i class="ri-wifi-line"></i> تم استعادة الاتصال بالإنترنت';
        setTimeout(function () { banner.style.display = 'none'; }, 2500);
      }
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initNetworkListener);
    } else {
      initNetworkListener();
    }
  }

  global.CBSShared = {
    PUBLIC_BASE_URL: PUBLIC_BASE_URL,
    escapeHTML: escapeHTML,
    publicBaseUrl: publicBaseUrl
  };
})(typeof window !== 'undefined' ? window : globalThis);

/* ===== إشعار ملفات تعريف الارتباط =====
   المنصة لا تستخدم إلا ملفاً ضرورياً واحداً (refreshToken: httpOnly، آمن،
   لإبقاء الجلسة) والتخزين المحلي للإعدادات. لا تتبع ولا إعلانات — فالإشعار
   يقول ذلك بصدق، ويحفظ الموافقة مع رقم إصدار السياسة: إن أُضيفت لاحقاً
   ملفات اختيارية (تحليلات مثلاً) يُرفع CONSENT_VERSION ويُسأل المستخدم من جديد،
   وتُقرأ الموافقة من CBSShared.cookieConsent() قبل تحميلها. */
(function (global) {
  if (typeof document === 'undefined') return;
  var KEY = 'cbs_cookie_consent', CONSENT_VERSION = 1;
  function read() { try { var v = JSON.parse(localStorage.getItem(KEY) || 'null'); return v && v.v === CONSENT_VERSION ? v : null; } catch (e) { return null; } }
  if (global.CBSShared) global.CBSShared.cookieConsent = function () { var c = read(); return { decided: !!c, essential: true, analytics: !!(c && c.analytics) }; };
  if (read()) return;

  function show() {
    if (read() || document.getElementById('cbsConsent')) return;
    // الجولة الترحيبية أو نافذة مفتوحة: ننتظر بدل أن نتراكم فوقها
    if (document.querySelector('.cbs-onboarding')) {
      global.addEventListener('cbs:onboarding-done', function () { setTimeout(show, 800); }, { once: true });
      return;
    }
    if (document.querySelector('.modal-overlay.show, .modal-overlay.active')) { setTimeout(show, 2500); return; }
    var st = document.createElement('style');
    st.textContent =
      '.cbs-consent{position:fixed;inset-inline:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:9995;max-width:560px;margin-inline:auto;' +
      'background:var(--bg-modal,#fff);color:var(--text-main,#111827);border:1px solid var(--border,#e5e7eb);border-radius:18px;padding:14px 16px;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.18);font-family:inherit;direction:rtl;display:flex;flex-direction:column;gap:10px;animation:cbsConsentIn .32s ease-out}' +
      'body:has(#bottom-nav) .cbs-consent{bottom:calc(86px + env(safe-area-inset-bottom,0px))}' +
      '[data-theme="dark"] .cbs-consent{background:var(--bg-modal,#161616)}' +
      'body:has(#cbsConsent) .kedy-global-fab{opacity:0;pointer-events:none}' +
      '.cbs-consent b{display:flex;align-items:center;gap:8px;font-size:.95rem}' +
      '.cbs-consent p{margin:0;font-size:.85rem;line-height:1.7;color:var(--text-secondary,#4b5563)}' +
      '.cbs-consent .cc-acts{display:flex;gap:8px;align-items:center}' +
      '.cbs-consent .cc-ok{flex:1;min-height:44px;border:0;border-radius:12px;background:var(--primary,#2563eb);color:#fff;font:inherit;font-weight:800;cursor:pointer}' +
      '.cbs-consent .cc-more{min-height:44px;display:inline-flex;align-items:center;padding:0 14px;border-radius:12px;color:var(--primary-text,var(--primary,#2563eb));font-weight:700;text-decoration:none;font-size:.88rem}' +
      '@keyframes cbsConsentIn{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}' +
      '@media (prefers-reduced-motion:reduce){.cbs-consent{animation:none}}';
    document.head.appendChild(st);
    var box = document.createElement('div');
    box.id = 'cbsConsent';
    box.className = 'cbs-consent';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-live', 'polite');
    box.setAttribute('aria-labelledby', 'cbsConsentTitle');
    box.innerHTML =
      '<b id="cbsConsentTitle"><i class="ri-shield-check-line" aria-hidden="true"></i> ملفات تعريف الارتباط</b>' +
      '<p>نستخدم ملفاً ضرورياً واحداً لإبقائك مسجّلاً بأمان، ونحفظ إعداداتك (مثل الوضع الليلي) على جهازك. لا نستخدم ملفات تتبّع ولا إعلانات.</p>' +
      '<div class="cc-acts"><button type="button" class="cc-ok">موافق</button><a class="cc-more" href="/privacy.html#cookies">التفاصيل</a></div>';
    box.querySelector('.cc-ok').addEventListener('click', function () {
      try { localStorage.setItem(KEY, JSON.stringify({ v: CONSENT_VERSION, at: new Date().toISOString(), essential: true, analytics: false })); } catch (e) {}
      box.style.transition = 'opacity .2s, transform .2s'; box.style.opacity = '0'; box.style.transform = 'translateY(12px)';
      setTimeout(function () { box.remove(); }, 220);
    });
    document.body.appendChild(box);
  }
  // بعد ظهور الصفحة، لا فوقها لحظة التحميل
  function later() { setTimeout(show, 1200); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', later); else later();
})(typeof window !== 'undefined' ? window : globalThis);

/* ===== وضع الأداء مبكراً =====
   طبقات blur (backdrop-filter، 25 موضعاً في style.css) تخنق التمرير على الهواتف
   الضعيفة. كان perf-lite يُفعَّل داخل تطبيق أندرويد فقط ومن CBS.init — أي بعد
   أول رسم. الآن يُفعَّل هنا قبل ذلك، ولمتصفحات الهواتف الضعيفة أيضاً. */
(function () {
  if (typeof document === 'undefined') return;
  try {
    var d = document.documentElement, n = navigator;
    var androidApp = !!(window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'android');
    var phone = window.matchMedia && matchMedia('(pointer: coarse)').matches;
    var lowEnd = (n.deviceMemory && n.deviceMemory <= 4) || (n.hardwareConcurrency && n.hardwareConcurrency <= 4) || (n.connection && n.connection.saveData);
    var lessTransparency = window.matchMedia && matchMedia('(prefers-reduced-transparency: reduce)').matches;
    if (androidApp || (phone && lowEnd) || lessTransparency) d.classList.add('perf-lite');
  } catch (e) { /* لا شيء */ }
})();
