/**
 * مقاييس تجربة الحضور بالبطاقة — أرقام تُعرض على الإدارة بعد فترة التجربة.
 *
 * كل رقم هنا مشتق من السجلات الفعلية (nfc_taps و nfc_gate_events و nfc_sessions)،
 * والرقم الوحيد المبني على افتراض هو "الوقت الموفَّر"، ويُعاد الافتراض معه صراحةً.
 */
const NfcTap = require("../models/NfcTap");
const NfcSession = require("../models/NfcSession");
const NfcGateEvent = require("../models/NfcGateEvent");

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
}
function latencyStats(values) {
  const v = values.filter(x => Number.isFinite(x) && x >= 0 && x < 60000).sort((a, b) => a - b);
  return {
    samples: v.length,
    median: quantile(v, 0.5),
    p95: quantile(v, 0.95),
    underOneSecond: v.length ? Math.round((v.filter(x => x < 1000).length / v.length) * 1000) / 10 : null
  };
}
const countBy = (rows, key) => rows.reduce((a, r) => { const k = r[key] || "none"; a[k] = (a[k] || 0) + 1; return a; }, {});
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

async function compute({ days = 30, manualSec = 6, now = Date.now() } = {}) {
  const since = new Date(now - days * 86400000);
  const [taps, events, sessions] = await Promise.all([
    NfcTap.find({ receivedAt: { $gte: since } }).select("session method result reason flags latencyMs receivedAt clientTappedAt direction").lean(),
    NfcGateEvent.find({ at: { $gte: since } }).select("decision reason method flags latencyMs at").lean(),
    NfcSession.find({ openedAt: { $gte: since } }).select("openedAt closedAt closesAt status").lean()
  ]);
  const inRange = (d) => d && new Date(d).getTime() >= since.getTime();
  const T = taps.filter(t => inRange(t.receivedAt));
  const E = events.filter(e => inRange(e.at));
  const S = sessions.filter(s => inRange(s.openedAt));

  /* ── المحاضرات ── */
  const live = T.filter(t => t.method === "nfc");
  const offline = T.filter(t => t.method === "offline_sync");
  const offlineOk = offline.filter(t => t.result === "accepted" || t.result === "duplicate").length;
  const rejected = T.filter(t => t.result === "rejected");
  const flagCount = (rows, f) => rows.filter(r => (r.flags || []).includes(f)).length;

  // إيقاع الجلسة: من أول تسجيل مقبول إلى آخره ÷ عدد المقبولين — ثوانٍ لكل طالب
  const bySession = new Map();
  for (const t of T) {
    if (t.result !== "accepted" || t.direction === "out" || t.method === "offline_sync") continue;
    const k = String(t.session);
    const at = new Date(t.receivedAt).getTime();
    const e = bySession.get(k) || { n: 0, first: at, last: at };
    e.n++; e.first = Math.min(e.first, at); e.last = Math.max(e.last, at);
    bySession.set(k, e);
  }
  const paces = [], sizes = [];
  for (const e of bySession.values()) {
    sizes.push(e.n);
    if (e.n >= 5) paces.push((e.last - e.first) / 1000 / (e.n - 1));
  }
  paces.sort((a, b) => a - b);
  const medianPace = paces.length ? Math.round(quantile(paces.map(p => p * 10), 0.5)) / 10 : null;
  const totalStudents = sizes.reduce((a, b) => a + b, 0);
  const savedSec = medianPace !== null ? Math.max(0, (manualSec - medianPace) * totalStudents) : null;

  /* ── البوابة ── */
  const gateOnline = E.filter(e => e.method === "online" || e.method === "kiosk");
  const gateOffline = E.filter(e => e.method === "offline");

  return {
    range: { days, since, until: new Date(now) },
    lecture: {
      taps: T.length,
      byMethod: countBy(T, "method"),
      byResult: countBy(T, "result"),
      rejectReasons: countBy(rejected, "reason"),
      latency: latencyStats(live.map(t => t.latencyMs)),
      offlineSync: { total: offline.length, ok: offlineOk, rate: pct(offlineOk, offline.length) },
      flags: {
        photoMismatch: flagCount(T, "photo_mismatch"),
        burst: flagCount(T, "burst"),
        clockSkew: flagCount(T, "clock_skew")
      },
      sessions: {
        opened: S.length,
        approved: S.filter(s => s.status === "approved").length,
        pendingApproval: S.filter(s => s.status === "open" || s.status === "closed").length,
        withCardTaps: bySession.size,
        medianSecondsPerStudent: medianPace,
        pacedSessions: paces.length
      },
      timeSaved: {
        // الافتراض يُعاد مع الرقم: لا نعرض توفيراً بلا أساسه
        assumptionManualSecondsPerStudent: manualSec,
        students: totalStudents,
        minutes: savedSec !== null ? Math.round(savedSec / 60) : null
      }
    },
    gate: {
      events: E.length,
      byDecision: countBy(E, "decision"),
      byMethod: countBy(E, "method"),
      denyReasons: countBy(E.filter(e => e.decision === "deny"), "reason"),
      latency: latencyStats(gateOnline.map(e => e.latencyMs)),
      offlineEvents: gateOffline.length,
      photoMismatch: flagCount(E, "photo_mismatch")
    }
  };
}

module.exports = { compute, quantile, latencyStats };
