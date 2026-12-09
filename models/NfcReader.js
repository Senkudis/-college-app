/**
 * قارئ NFC ثابت (بوابة أو باب قاعة) — المرحلة الثانية، تجريبية خلف NFC_ATTENDANCE_ENABLED.
 *
 * يتحقق القارئ بمفتاح جهاز يُعرض مرة واحدة عند الإنشاء أو التدوير، ولا نخزّن
 * منه إلا هاشه (SHA-256) وأول أحرفه للتعرّف عليه في القائمة.
 * `salt` عشوائي لكل قارئ: يُستخدم في قائمة السماح المؤقتة (هاش المعرّفات لا
 * المعرّفات نفسها)، فلا تصلح قائمة قارئ مسروق لقارئ آخر.
 */
const mongoose = require("mongoose");

const NfcReaderSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    location: { type: String, trim: true, maxlength: 120, default: "" },
    type: { type: String, enum: ["esp32", "phone", "usb"], default: "esp32" },
    direction: { type: String, enum: ["in", "out", "both"], default: "both" },
    active: { type: Boolean, default: true },
    keyPrefix: { type: String, required: true },
    keyHash: { type: String, required: true },
    salt: { type: String, required: true },
    allowedRoles: { type: [String], default: ["student", "leader"] },
    // ساعات العمل بتوقيت الكلية (CRON_TZ). فارغة = طوال اليوم كل الأيام
    hours: {
      from: { type: String, default: null }, // "07:00"
      to: { type: String, default: null },   // "18:00"
      days: { type: [Number], default: [] }   // 0 = الأحد … 6 = السبت. فارغة = كل الأيام
    },
    lastSeenAt: { type: Date, default: null },
    lastIp: { type: String, default: null },
    firmware: { type: String, default: null, maxlength: 40 },
    // حسابات البوّابين المسموح لها تشغيل هذا القارئ من هاتف (وضع البوابة)
    operators: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }
  },
  { timestamps: true, collection: "nfc_readers" }
);

module.exports = mongoose.model("NfcReader", NfcReaderSchema);
