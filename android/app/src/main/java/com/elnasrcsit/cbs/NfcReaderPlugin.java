package com.elnasrcsit.cbs;

import android.app.Activity;
import android.content.Intent;
import android.nfc.NdefMessage;
import android.nfc.NdefRecord;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.nfc.tech.Ndef;
import android.os.Bundle;
import android.provider.Settings;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * قارئ بطاقات NFC للحضور (ميزة تجريبية).
 *
 * لماذا إضافة أصلية: Web NFC (NDEFReader) لا يعمل داخل WebView التطبيق، ولا
 * يقرأ بطاقات Mifare Classic. وضع القارئ (enableReaderMode) يكتشف أي بطاقة
 * ISO 14443 ويعطينا معرّفها (UID) — ومنها Mifare Classic 1K الحالية —
 * ويقرأ سجل NDEF النصي الموقّع إن وُجد (بطاقات NTAG).
 *
 * لا نقرأ أي قطاعات من الذاكرة ولا نكتب شيئاً على البطاقة.
 * يعمل فقط والتطبيق في الواجهة، ويتوقف تلقائياً عند الخروج منه.
 *
 * JS:
 *   NfcReader.isAvailable() → { supported, enabled }
 *   NfcReader.startScan() / stopScan()
 *   NfcReader.openSettings()
 *   addListener('tag', { uid, ndefText, techs, at })
 */
@CapacitorPlugin(name = "NfcReader")
public class NfcReaderPlugin extends Plugin {

    private static final long DEBOUNCE_MS = 1500;

    private boolean scanning = false;
    private String lastUid = null;
    private long lastAt = 0;

    private NfcAdapter adapter() {
        Activity a = getActivity();
        return a == null ? null : NfcAdapter.getDefaultAdapter(a);
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        NfcAdapter nfc = adapter();
        JSObject ret = new JSObject();
        ret.put("supported", nfc != null);
        ret.put("enabled", nfc != null && nfc.isEnabled());
        call.resolve(ret);
    }

    @PluginMethod
    public void startScan(PluginCall call) {
        NfcAdapter nfc = adapter();
        if (nfc == null) { call.reject("هذا الجهاز لا يدعم NFC", "NOT_SUPPORTED"); return; }
        if (!nfc.isEnabled()) { call.reject("خاصية NFC مطفأة في إعدادات الجهاز", "DISABLED"); return; }
        scanning = true;
        enableReader();
        call.resolve();
    }

    @PluginMethod
    public void stopScan(PluginCall call) {
        scanning = false;
        disableReader();
        call.resolve();
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_NFC_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("تعذر فتح إعدادات NFC");
        }
    }

    private void enableReader() {
        final Activity activity = getActivity();
        final NfcAdapter nfc = adapter();
        if (activity == null || nfc == null) return;
        activity.runOnUiThread(() -> {
            try {
                Bundle extras = new Bundle();
                extras.putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 250);
                int flags = NfcAdapter.FLAG_READER_NFC_A
                        | NfcAdapter.FLAG_READER_NFC_B
                        | NfcAdapter.FLAG_READER_NFC_F
                        | NfcAdapter.FLAG_READER_NFC_V
                        | NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS; // الصفحة تصدر صوتها الخاص (نجاح/رفض)
                nfc.enableReaderMode(activity, this::onTag, flags, extras);
            } catch (Exception ignored) { }
        });
    }

    private void disableReader() {
        final Activity activity = getActivity();
        final NfcAdapter nfc = adapter();
        if (activity == null || nfc == null) return;
        activity.runOnUiThread(() -> {
            try { nfc.disableReaderMode(activity); } catch (Exception ignored) { }
        });
    }

    private void onTag(Tag tag) {
        byte[] id = tag.getId();
        if (id == null || id.length == 0) return;
        String uid = toHex(id);
        long now = System.currentTimeMillis();
        // البطاقة الموضوعة على الهاتف تُكتشف مراراً — حدث واحد لكل لمسة
        if (uid.equals(lastUid) && now - lastAt < DEBOUNCE_MS) { lastAt = now; return; }
        lastUid = uid;
        lastAt = now;

        JSObject data = new JSObject();
        data.put("uid", uid);
        data.put("at", now);
        data.put("techs", new JSArray(Arrays.asList(tag.getTechList())));
        String text = readSignedText(tag);
        if (text != null) data.put("ndefText", text);
        String uri = readSunUri(tag);
        if (uri != null) data.put("ndefUri", uri);
        notifyListeners("tag", data);
    }

    /** أول سجل نصي يبدأ بـ NC1. (الرمز الموقّع) — دون أي اتصال إضافي بالبطاقة إن أمكن. */
    private String readSignedText(Tag tag) {
        Ndef ndef = Ndef.get(tag);
        if (ndef == null) return null;
        try {
            NdefMessage msg = ndef.getCachedNdefMessage();
            if (msg == null) return null;
            for (NdefRecord r : msg.getRecords()) {
                String t = textOf(r);
                if (t != null && t.startsWith("NC1.") && t.length() <= 120) return t;
            }
        } catch (Exception ignored) { }
        return null;
    }

    /** رابط NTAG 424 SUN (فيه picc_data و cmac) — يتغير مع كل لمسة فيُقرأ من الرسالة الحالية */
    private String readSunUri(Tag tag) {
        Ndef ndef = Ndef.get(tag);
        if (ndef == null) return null;
        try {
            NdefMessage msg = ndef.getCachedNdefMessage();
            if (msg == null) return null;
            for (NdefRecord r : msg.getRecords()) {
                android.net.Uri u = r.toUri();
                if (u == null) continue;
                String s = u.toString();
                if (s.length() <= 300 && s.contains("picc_data=") && s.contains("cmac=")) return s;
            }
        } catch (Exception ignored) { }
        return null;
    }

    private static String textOf(NdefRecord r) {
        if (r.getTnf() != NdefRecord.TNF_WELL_KNOWN || !Arrays.equals(r.getType(), NdefRecord.RTD_TEXT)) return null;
        byte[] p = r.getPayload();
        if (p == null || p.length < 1) return null;
        int langLen = p[0] & 0x3F;
        boolean utf16 = (p[0] & 0x80) != 0;
        if (1 + langLen > p.length) return null;
        return new String(p, 1 + langLen, p.length - 1 - langLen, utf16 ? StandardCharsets.UTF_16 : StandardCharsets.UTF_8).trim();
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format("%02X", b));
        return sb.toString();
    }

    // وضع القارئ يعمل والنشاط في الواجهة فقط: نوقفه عند الخروج ونعيده عند العودة
    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (scanning) disableReader();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (scanning) enableReader();
    }
}
