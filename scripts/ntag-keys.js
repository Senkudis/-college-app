#!/usr/bin/env node
/**
 * يولّد مفاتيح NTAG 424 ويضيفها إلى ملف .env على الخادم نفسه — لا يطبع أي قيمة.
 *
 *   node scripts/ntag-keys.js            مفاتيح الإنتاج: NTAG_SDM_META_KEY + NTAG_SDM_MASTER_KEY
 *   node scripts/ntag-keys.js --shared   مفتاح التجربة: NTAG_SDM_SHARED_KEY
 *   node scripts/ntag-keys.js --env /path/to/.env
 *
 * لا يستبدل مفتاحاً موجوداً: تغيير المفتاح يُبطل كل البطاقات المهيأة به.
 * انسخ ملف .env إلى مكان آمن بعد التشغيل — ضياع المفتاح الرئيسي يعني إعادة تهيئة كل البطاقات.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const args = process.argv.slice(2);
const envIdx = args.indexOf("--env");
const envPath = envIdx >= 0 ? path.resolve(args[envIdx + 1]) : path.join(__dirname, "..", ".env");
const names = args.includes("--shared") ? ["NTAG_SDM_SHARED_KEY"] : ["NTAG_SDM_META_KEY", "NTAG_SDM_MASTER_KEY"];

let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
const has = (n) => new RegExp(`^${n}=[0-9a-fA-F]{32}\s*$`, "m").test(text);
const added = [], kept = [];
for (const n of names) {
  if (has(n)) { kept.push(n); continue; }
  const v = crypto.randomBytes(16).toString("hex");
  const line = `${n}=${v}`;
  if (new RegExp(`^${n}=.*$`, "m").test(text)) text = text.replace(new RegExp(`^${n}=.*$`, "m"), line);
  else text += (text && !text.endsWith("\n") ? "\n" : "") + line + "\n";
  added.push(n);
}
if (added.length) fs.writeFileSync(envPath, text, { mode: 0o600 });
console.log(`الملف: ${envPath}`);
if (added.length) console.log(`أُضيف: ${added.join("، ")}`);
if (kept.length) console.log(`موجود مسبقاً (لم يُغيَّر): ${kept.join("، ")}`);
console.log("أعد تشغيل التطبيق ليقرأ المفاتيح.");
