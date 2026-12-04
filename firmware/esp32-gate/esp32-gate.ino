/*
 * قارئ بوابة كلية النصر التقنية — ESP32 + PN532 (المرحلة الثانية، تجريبي)
 *
 * يقرأ معرّف البطاقة الجامعية (Mifare Classic / NTAG) ويسأل المنصة:
 *   POST /api/nfc/gate/check  →  سماح (أخضر + نغمة قصيرة + فتح القفل) أو رفض (أحمر + نغمة طويلة)
 *
 * عند انقطاع الشبكة أو بطء الخادم يقرر من «قائمة السماح» المحفوظة على
 * الذاكرة (هاش المعرّفات لا المعرّفات نفسها)، ويحفظ الحدث ليرفعه لاحقاً
 * إلى /api/nfc/gate/events، فلا يضيع سجل أي عبور.
 *
 * المكتبات (Library Manager):
 *   - Adafruit PN532 (ومعها Adafruit BusIO)
 *   - ArduinoJson 7.x
 *   - (اختياري للشاشة، GATE_TFT=1) TFT_eSPI و TJpg_Decoder — انظر README «الشاشة وصورة الطالب»
 * اللوحة: esp32 by Espressif (الإصدار 3.x)، واختر "ESP32 Dev Module".
 *
 * الإعدادات في config.h (انسخه من config.example.h). التفاصيل في README.md.
 */
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <Wire.h>
#include <Adafruit_PN532.h>
#include <ArduinoJson.h>
#include <mbedtls/md.h>
#include <time.h>
#include <vector>
#include <algorithm>

#include "config.h"

#define FIRMWARE_VERSION "gate-1.1.0"

#ifndef GATE_TFT
#define GATE_TFT 0
#endif
#ifndef SCREEN_HOLD_MS
#define SCREEN_HOLD_MS 4000
#endif
#if GATE_TFT
#include <TFT_eSPI.h>
#include <TJpg_Decoder.h>
#endif

// PN532 بوضع I2C مع توصيل IRQ و RSTO (أثبت من الاعتماد على I2C وحده)
#ifndef PIN_PN532_IRQ
#define PIN_PN532_IRQ  4
#endif
#ifndef PIN_PN532_RST
#define PIN_PN532_RST  16
#endif

static const char *ALLOW_FILE = "/allow.json";
static const char *QUEUE_FILE = "/queue.txt";
static const size_t QUEUE_MAX = 400;

Adafruit_PN532 nfc(PIN_PN532_IRQ, PIN_PN532_RST, &Wire);
WiFiClientSecure tls;

/* ───────────── قائمة السماح المحلية ───────────── */
struct Allowlist {
  bool loaded = false;
  bool active = true;
  String etag, salt, hoursFrom, hoursTo;
  std::vector<int> days;
  std::vector<String> entries; // مرتبة: بحث ثنائي
} allow;

/* ───────────── طابور الأحداث دون اتصال ───────────── */
struct QueuedEvent {
  String id, uid;
  bool allowed;
  uint32_t at;     // ثوانٍ منذ 1970، أو 0 إن لم تُضبط الساعة بعد
};
std::vector<QueuedEvent> queue;

uint32_t bootId = 0, eventCounter = 0;
String lastUid;
unsigned long lastUidAt = 0, lastAllowlistAt = 0, lastFlushAt = 0, lastBeatAt = 0, lastWifiTry = 0, relayUntil = 0;
bool timeSynced = false;

/* ═══════════════ أدوات ═══════════════ */

String hexUid(const uint8_t *uid, uint8_t len) {
  static const char *H = "0123456789ABCDEF";
  String s;
  s.reserve(len * 2);
  for (uint8_t i = 0; i < len; i++) { s += H[uid[i] >> 4]; s += H[uid[i] & 0x0F]; }
  return s;
}

// HMAC-SHA256(salt, uid) — أول 8 بايت hex، مطابق لـ utils/nfcGate.js allowlistHash
String allowHash(const String &salt, const String &uid) {
  uint8_t out[32];
  mbedtls_md_context_t ctx;
  mbedtls_md_init(&ctx);
  mbedtls_md_setup(&ctx, mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), 1);
  mbedtls_md_hmac_starts(&ctx, (const unsigned char *)salt.c_str(), salt.length());
  mbedtls_md_hmac_update(&ctx, (const unsigned char *)uid.c_str(), uid.length());
  mbedtls_md_hmac_finish(&ctx, out);
  mbedtls_md_free(&ctx);
  char hex[17];
  for (int i = 0; i < 8; i++) sprintf(hex + 2 * i, "%02x", out[i]);
  hex[16] = 0;
  return String(hex);
}

uint32_t nowEpoch() {
  time_t t = time(nullptr);
  return t > 1700000000 ? (uint32_t)t : 0;
}

/* ───────────── الضوء والصوت والقفل ───────────── */
// يفتح فوراً دون انتظار: الشاشة (إن وُجدت) تجلب الصورة والباب مفتوح أصلاً
void openNow() {
  digitalWrite(PIN_LED_OK, HIGH);
  tone(PIN_BUZZER, 2093, 120);
  if (PIN_RELAY >= 0) {
    digitalWrite(PIN_RELAY, RELAY_ACTIVE_HIGH ? HIGH : LOW);
    relayUntil = millis() + RELAY_OPEN_MS;
  }
}
void settleAllow(unsigned long since) {
  long left = 900 - (long)(millis() - since);
  if (left > 0) delay(left);
  digitalWrite(PIN_LED_OK, LOW);
}
void signalAllow() { unsigned long t = millis(); openNow(); settleAllow(t); }

void signalDeny() {
  for (int i = 0; i < 2; i++) {
    digitalWrite(PIN_LED_ERR, HIGH);
    tone(PIN_BUZZER, 330, 220);
    delay(300);
    digitalWrite(PIN_LED_ERR, LOW);
    delay(120);
  }
}

void signalFault(int blinks) { // أعطال الإعداد: ومضات حمراء سريعة
  for (int i = 0; i < blinks; i++) { digitalWrite(PIN_LED_ERR, HIGH); delay(80); digitalWrite(PIN_LED_ERR, LOW); delay(80); }
}

void relayTick() {
  if (PIN_RELAY >= 0 && relayUntil && (long)(millis() - relayUntil) >= 0) {
    digitalWrite(PIN_RELAY, RELAY_ACTIVE_HIGH ? LOW : HIGH);
    relayUntil = 0;
  }
}

/* ═══════════════ الشاشة (اختيارية) ═══════════════
   شاشة SPI بدقة 240×320 (ILI9341 أو ST7789). بعد كل مسح: إطار أخضر أو أحمر،
   وصورة الطالب 120×150 من المنصة ليقارنها الحارس بالوجه. لا نصوص عربية على
   الشاشة (تحتاج خطوطاً وتشكيلاً لا يتسع لهما المتحكم) — اللون والصورة يكفيان. */
#if GATE_TFT
TFT_eSPI tft;
unsigned long screenUntil = 0;

bool tftOutput(int16_t x, int16_t y, uint16_t w, uint16_t h, uint16_t *bitmap) {
  if (y >= tft.height()) return false;
  tft.pushImage(x, y, w, h, bitmap);
  return true;
}

void screenIdle() {
  tft.fillScreen(TFT_BLACK);
  // دائرة «قرّب البطاقة» في المنتصف
  tft.drawCircle(tft.width() / 2, tft.height() / 2, 54, TFT_DARKGREY);
  tft.drawCircle(tft.width() / 2, tft.height() / 2, 55, TFT_DARKGREY);
  tft.fillRoundRect(tft.width() / 2 - 22, tft.height() / 2 - 32, 44, 64, 6, TFT_DARKGREY);
  screenUntil = 0;
}

void screenBegin() {
  tft.init();
  tft.setRotation(0);
#ifdef PIN_TFT_BL
  pinMode(PIN_TFT_BL, OUTPUT); digitalWrite(PIN_TFT_BL, HIGH);
#endif
  TJpgDec.setJpgScale(1);
  TJpgDec.setSwapBytes(true);
  TJpgDec.setCallback(tftOutput);
  screenIdle();
}

// يجلب الصورة الصغيرة بالرابط الموقّع ويرسمها في الإطار. لا يعيد المحاولة: الحارس لا ينتظر
bool drawPhoto(const String &path, int x, int y) {
  if (!path.length() || WiFi.status() != WL_CONNECTED) return false;
  HTTPClient http;
  http.setReuse(true);
  http.setConnectTimeout(1500);
  http.setTimeout(1500);
  if (!http.begin(tls, String(SERVER_URL) + path)) return false;
  int code = http.GET();
  int len = http.getSize();
  bool ok = false;
  if (code == 200 && len > 0 && len < 40000) {
    uint8_t *buf = (uint8_t *)malloc(len);
    if (buf) {
      int got = http.getStreamPtr()->readBytes(buf, len);
      if (got == len) ok = TJpgDec.drawJpg(x, y, buf, len) == JDR_OK;
      free(buf);
    }
  }
  http.end();
  return ok;
}

void screenResult(bool allow, const String &photo) {
  uint16_t c = allow ? TFT_GREEN : TFT_RED;
  tft.fillScreen(TFT_BLACK);
  for (int i = 0; i < 10; i++) tft.drawRect(i, i, tft.width() - 2 * i, tft.height() - 2 * i, c);
  const int px = (tft.width() - 120) / 2, py = 40;
  if (!drawPhoto(photo, px, py)) {
    // بلا صورة: رمز كبير (صح أو خطأ) بدل الإطار الفارغ
    int cx = tft.width() / 2, cy = py + 75;
    if (allow) { for (int t = -3; t <= 3; t++) { tft.drawLine(cx - 40, cy + t, cx - 10, cy + 30 + t, c); tft.drawLine(cx - 10, cy + 30 + t, cx + 45, cy - 30 + t, c); } }
    else { for (int t = -3; t <= 3; t++) { tft.drawLine(cx - 35 + t, cy - 35, cx + 35 + t, cy + 35, c); tft.drawLine(cx + 35 + t, cy - 35, cx - 35 + t, cy + 35, c); } }
  }
  tft.fillRoundRect(20, tft.height() - 70, tft.width() - 40, 40, 10, c);
  screenUntil = millis() + SCREEN_HOLD_MS;
}

void screenTick() {
  if (screenUntil && (long)(millis() - screenUntil) >= 0) screenIdle();
}
#else
void screenResult(bool, const String &) {}
void screenTick() {}
#endif

/* ═══════════════ الشبكة ═══════════════ */

void wifiTick() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastWifiTry < 5000 && lastWifiTry) return;
  lastWifiTry = millis();
  Serial.println("[wifi] connecting…");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void timeTick() {
  if (!timeSynced && WiFi.status() == WL_CONNECTED && nowEpoch()) {
    timeSynced = true;
    Serial.printf("[time] synced: %lu\n", (unsigned long)nowEpoch());
  }
}

// طلب واحد للخادم. يعيد رمز HTTP (أو قيمة سالبة عند خطأ الشبكة) ويملأ body.
int request(const char *method, const String &path, const String &payload, String &body, uint32_t timeoutMs) {
  if (WiFi.status() != WL_CONNECTED) return -1;
  HTTPClient http;
  http.setReuse(true);               // إبقاء اتصال TLS مفتوحاً يوفّر ~1 ثانية في كل فحص
  http.setConnectTimeout(timeoutMs);
  http.setTimeout(timeoutMs);
  if (!http.begin(tls, String(SERVER_URL) + path)) return -2;
  http.addHeader("X-Reader-Key", READER_KEY);
  int code;
  if (strcmp(method, "POST") == 0) {
    http.addHeader("Content-Type", "application/json");
    code = http.POST(payload);
  } else {
    code = http.GET();
  }
  body = code > 0 ? http.getString() : String();
  http.end();
  return code;
}

/* ═══════════════ قائمة السماح ═══════════════ */

bool parseAllowlist(const String &json) {
  JsonDocument doc;
  if (deserializeJson(doc, json)) return false;
  if (!doc["success"].as<bool>() || doc["unchanged"].as<bool>()) return false;
  Allowlist next;
  next.loaded = true;
  next.active = doc["active"] | true;
  next.etag = doc["etag"].as<String>();
  next.salt = doc["salt"].as<String>();
  if (!doc["hours"].isNull()) {
    next.hoursFrom = doc["hours"]["from"] | "";
    next.hoursTo = doc["hours"]["to"] | "";
    for (JsonVariant d : doc["hours"]["days"].as<JsonArray>()) next.days.push_back(d.as<int>());
  }
  JsonArray arr = doc["entries"].as<JsonArray>();
  next.entries.reserve(arr.size());
  for (JsonVariant e : arr) next.entries.push_back(e.as<String>());
  std::sort(next.entries.begin(), next.entries.end());
  if (next.salt.isEmpty()) return false;
  allow = std::move(next);
  return true;
}

void loadAllowlistFromFlash() {
  File f = LittleFS.open(ALLOW_FILE, "r");
  if (!f) return;
  String json = f.readString();
  f.close();
  if (parseAllowlist(json)) Serial.printf("[allow] loaded from flash: %u cards\n", (unsigned)allow.entries.size());
}

void refreshAllowlist() {
  String body;
  String path = "/api/nfc/gate/allowlist";
  if (allow.loaded && allow.etag.length()) path += "?etag=" + allow.etag;
  int code = request("GET", path, "", body, 8000);
  lastAllowlistAt = millis();
  if (code != 200) { Serial.printf("[allow] refresh failed: %d\n", code); if (code == 401) signalFault(6); return; }
  if (body.indexOf("\"unchanged\":true") >= 0) return;
  if (parseAllowlist(body)) {
    File f = LittleFS.open(ALLOW_FILE, "w");
    if (f) { f.print(body); f.close(); }
    Serial.printf("[allow] updated: %u cards, etag %s\n", (unsigned)allow.entries.size(), allow.etag.c_str());
  }
}

bool withinHoursLocal() {
  if (!timeSynced) return true; // بلا ساعة مضبوطة لا نمنع بسبب الوقت
  time_t t = time(nullptr);
  struct tm lt;
  localtime_r(&t, &lt);
  if (!allow.days.empty() && std::find(allow.days.begin(), allow.days.end(), lt.tm_wday) == allow.days.end()) return false;
  if (allow.hoursFrom.isEmpty() || allow.hoursTo.isEmpty()) return true;
  char hhmm[6];
  snprintf(hhmm, sizeof(hhmm), "%02d:%02d", lt.tm_hour, lt.tm_min);
  String now(hhmm);
  return allow.hoursFrom <= allow.hoursTo
    ? (now >= allow.hoursFrom && now < allow.hoursTo)
    : (now >= allow.hoursFrom || now < allow.hoursTo);
}

bool offlineDecision(const String &uid) {
  if (!allow.loaded || !allow.active) return false;
  if (!withinHoursLocal()) return false;
  return std::binary_search(allow.entries.begin(), allow.entries.end(), allowHash(allow.salt, uid));
}

/* ═══════════════ طابور الأحداث ═══════════════ */

void saveQueue() {
  File f = LittleFS.open(QUEUE_FILE, "w");
  if (!f) return;
  for (auto &e : queue) f.printf("%s,%s,%d,%lu\n", e.id.c_str(), e.uid.c_str(), e.allowed ? 1 : 0, (unsigned long)e.at);
  f.close();
}

void loadQueue() {
  File f = LittleFS.open(QUEUE_FILE, "r");
  if (!f) return;
  while (f.available()) {
    String line = f.readStringUntil('\n');
    int a = line.indexOf(','), b = line.indexOf(',', a + 1), c = line.indexOf(',', b + 1);
    if (a < 0 || b < 0 || c < 0) continue;
    queue.push_back({ line.substring(0, a), line.substring(a + 1, b), line.substring(b + 1, c) == "1", (uint32_t)line.substring(c + 1).toInt() });
  }
  f.close();
  if (!queue.empty()) Serial.printf("[queue] restored %u events\n", (unsigned)queue.size());
}

void enqueue(const String &uid, bool allowed) {
  if (queue.size() >= QUEUE_MAX) queue.erase(queue.begin()); // الأقدم يخرج أولاً
  char id[24];
  snprintf(id, sizeof(id), "%08lx-%lu", (unsigned long)bootId, (unsigned long)++eventCounter);
  queue.push_back({ String(id), uid, allowed, nowEpoch() });
  saveQueue();
}

void flushQueue() {
  lastFlushAt = millis();
  if (queue.empty() || WiFi.status() != WL_CONNECTED) return;
  size_t n = std::min(queue.size(), (size_t)50);
  JsonDocument doc;
  JsonArray arr = doc["events"].to<JsonArray>();
  for (size_t i = 0; i < n; i++) {
    JsonObject o = arr.add<JsonObject>();
    o["client_event_id"] = queue[i].id;
    o["uid"] = queue[i].uid;
    o["decision"] = queue[i].allowed ? "allow" : "deny";
    o["at"] = queue[i].at;
    o["direction"] = DIRECTION;
  }
  String payload, body;
  serializeJson(doc, payload);
  int code = request("POST", "/api/nfc/gate/events", payload, body, 8000);
  if (code == 200) {
    // «recorded» و«duplicate» و«invalid» كلها نهائية — نحذفها من الطابور
    queue.erase(queue.begin(), queue.begin() + n);
    saveQueue();
    Serial.printf("[queue] flushed %u, %u left\n", (unsigned)n, (unsigned)queue.size());
  } else {
    Serial.printf("[queue] flush failed: %d\n", code);
  }
}

void heartbeat() {
  lastBeatAt = millis();
  String body;
  String payload = String("{\"firmware\":\"") + FIRMWARE_VERSION + "\",\"queue\":" + queue.size() + "}";
  int code = request("POST", "/api/nfc/gate/heartbeat", payload, body, 5000);
  if (code == 401) signalFault(6); // المفتاح خاطئ أو دُوِّر
}

/* ═══════════════ المسح ═══════════════ */

void handleCard(const String &uid) {
  String payload = String("{\"uid\":\"") + uid + "\",\"direction\":\"" + DIRECTION + "\"}";
  String body;
  unsigned long t0 = millis();
  int code = request("POST", "/api/nfc/gate/check", payload, body, CHECK_TIMEOUT_MS);

  if (code == 200) {
    JsonDocument doc;
    bool ok = !deserializeJson(doc, body) && String(doc["decision"] | "") == "allow";
    Serial.printf("[check] %s → %s (%s) %lums\n", uid.c_str(), ok ? "allow" : "deny",
                  (const char *)(doc["reason"] | "-"), millis() - t0);
    String photo = doc["photo"] | "";
    if (ok) { unsigned long t = millis(); openNow(); screenResult(true, photo); settleAllow(t); }
    else { screenResult(false, photo); signalDeny(); }
    return;
  }
  if (code == 401 || code == 404) {
    // مفتاح خاطئ أو الميزة مطفأة على الخادم: لا نفتح من القائمة المحلية
    Serial.printf("[check] server refused (%d)\n", code);
    signalFault(6);
    signalDeny();
    return;
  }
  // شبكة مقطوعة أو الخادم بطيء: القرار من القائمة المحلية، والحدث يُرفع لاحقاً
  bool ok = offlineDecision(uid);
  Serial.printf("[offline] %s → %s (code %d)\n", uid.c_str(), ok ? "allow" : "deny", code);
  enqueue(uid, ok);
  if (ok) { unsigned long t = millis(); openNow(); screenResult(true, ""); settleAllow(t); }
  else { screenResult(false, ""); signalDeny(); }
}

/* ═══════════════ الإعداد والحلقة ═══════════════ */

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\n[boot] %s\n", FIRMWARE_VERSION);

  pinMode(PIN_LED_OK, OUTPUT);
  pinMode(PIN_LED_ERR, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  if (PIN_RELAY >= 0) { pinMode(PIN_RELAY, OUTPUT); digitalWrite(PIN_RELAY, RELAY_ACTIVE_HIGH ? LOW : HIGH); }

  bootId = esp_random();
  if (!LittleFS.begin(true)) Serial.println("[fs] mount failed");
  loadAllowlistFromFlash();
  loadQueue();

  tls.setCACert(ROOT_CA);
  configTzTime(TZ_POSIX, "pool.ntp.org", "time.google.com");
  wifiTick();

#if GATE_TFT
  screenBegin();
#endif
  Wire.begin(PIN_SDA, PIN_SCL);
  nfc.begin();
  uint32_t ver = nfc.getFirmwareVersion();
  if (!ver) {
    Serial.println("[pn532] not found — check wiring and the I2C switch on the board");
    while (true) { signalFault(3); delay(1500); }
  }
  Serial.printf("[pn532] PN5%02X firmware %u.%u\n", (ver >> 24) & 0xFF, (ver >> 16) & 0xFF, (ver >> 8) & 0xFF);
  nfc.SAMConfig();

  digitalWrite(PIN_LED_OK, HIGH); delay(150); digitalWrite(PIN_LED_OK, LOW); // جاهز
}

void loop() {
  wifiTick();
  timeTick();
  relayTick();
  screenTick();

  uint8_t uidBytes[10];
  uint8_t uidLen = 0;
  if (nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uidBytes, &uidLen, 100) && (uidLen == 4 || uidLen == 7 || uidLen == 10)) {
    String uid = hexUid(uidBytes, uidLen);
    // البطاقة الموضوعة على القارئ تُقرأ مراراً — حدث واحد لكل لمسة
    if (!(uid == lastUid && millis() - lastUidAt < SAME_CARD_DEBOUNCE_MS)) handleCard(uid);
    lastUid = uid;
    lastUidAt = millis();
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    // دون شبكة: وميض أحمر خافت كل ثانيتين ليعرف الحارس أن القارئ يعمل محلياً
    static unsigned long lastBlink = 0;
    if (millis() - lastBlink > 2000) { lastBlink = millis(); digitalWrite(PIN_LED_ERR, HIGH); delay(15); digitalWrite(PIN_LED_ERR, LOW); }
    return;
  }

  if (!lastAllowlistAt || millis() - lastAllowlistAt > ALLOWLIST_REFRESH_MS) refreshAllowlist();
  else if (millis() - lastFlushAt > EVENTS_FLUSH_MS) flushQueue();
  else if (!lastBeatAt || millis() - lastBeatAt > HEARTBEAT_MS) heartbeat();
}
