// ─────────────────────────────────────────────────────────────
//  إعدادات قارئ البوابة — انسخ هذا الملف باسم config.h ثم عدّله.
//  config.h مستبعد من git لأنه يحوي مفتاح القارئ وكلمة سر الواي فاي.
// ─────────────────────────────────────────────────────────────
#pragma once

// الواي فاي (2.4GHz فقط — ESP32 لا يدعم 5GHz)
#define WIFI_SSID      "اسم-الشبكة"
#define WIFI_PASSWORD  "كلمة-سر-الشبكة"

// الخادم ومفتاح القارئ: انسخهما من صفحة «البوابة» بعد إضافة القارئ
// (زر «نسخ إعدادات ESP32»). المفتاح يظهر مرة واحدة فقط.
#define SERVER_URL  "https://elnasrcsit.website"
#define READER_KEY  "NR1.xxxxxxxxxxxxxxxxxxxxxxxx.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

// اتجاه هذا القارئ: "in" للدخول أو "out" للخروج
// (إن ضُبط القارئ في المنصة على اتجاه واحد فإعداد المنصة هو الذي يُعتمد)
#define DIRECTION   "in"

// توقيت الكلية بصيغة POSIX — الخرطوم UTC+2 بلا توقيت صيفي.
// (لاحظ أن الإشارة معكوسة في هذه الصيغة: UTC+2 تُكتب -2)
#define TZ_POSIX    "CAT-2"

// ── الأطراف (ESP32 DevKit) ──
#define PIN_SDA      21   // PN532 بوضع I2C
#define PIN_SCL      22
#define PIN_PN532_IRQ  4
#define PIN_PN532_RST  16
#define PIN_LED_OK   25   // أخضر
#define PIN_LED_ERR  26   // أحمر
#define PIN_BUZZER   27
#define PIN_RELAY    33   // اختياري: قفل الباب الكهربائي. -1 لتعطيله
#define RELAY_ACTIVE_HIGH  true
#define RELAY_OPEN_MS      3000

// ── الشاشة (اختيارية) ──
// 1 لتفعيل شاشة SPI بدقة 240×320 تعرض صورة الطالب. أطراف الشاشة نفسها (MOSI/SCK/CS/DC/RST)
// تُضبط في ملف User_Setup.h لمكتبة TFT_eSPI — انظر README.
#define GATE_TFT        0
#define PIN_TFT_BL      32   // إضاءة الشاشة الخلفية (احذف السطر إن كانت موصولة بـ3.3V مباشرة)
#define SCREEN_HOLD_MS  4000 // مدة بقاء الصورة قبل العودة لشاشة الانتظار

// ── التوقيتات ──
#define CHECK_TIMEOUT_MS       2500    // بعدها نقرر من قائمة السماح المحلية (أول اتصال TLS يأخذ ~1 ثانية)
#define ALLOWLIST_REFRESH_MS   (10UL * 60 * 1000)
#define EVENTS_FLUSH_MS        (30UL * 1000)
#define HEARTBEAT_MS           (60UL * 1000)
#define SAME_CARD_DEBOUNCE_MS  2000

// ── شهادة الجذر للتحقق من الخادم ──
// سلسلة شهادة elnasrcsit.website تنتهي عند هذا الجذر (صالح حتى 2038).
// إن غيّرت الاستضافة مزوّد الشهادة يوماً وتوقف الاتصال، استبدلها بجذر السلسلة الجديدة.
// لا تستخدم setInsecure() في التشغيل الفعلي: من دونه يستطيع أي أحد على الشبكة انتحال الخادم.
static const char ROOT_CA[] PROGMEM = R"PEM(
-----BEGIN CERTIFICATE-----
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
-----END CERTIFICATE-----
)PEM";
