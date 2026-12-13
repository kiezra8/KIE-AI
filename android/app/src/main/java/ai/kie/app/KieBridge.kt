package ai.kie.app

import android.Manifest
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.util.Locale

/**
 * window.KIEAndroid in the web app. Every method is called from the web page's JavaScript.
 * Results are returned as JSON strings.
 */
class KieBridge(private val activity: MainActivity) : TextToSpeech.OnInitListener {

    private val tts = TextToSpeech(activity, this)
    @Volatile private var ttsReady = false

    override fun onInit(status: Int) {
        ttsReady = status == TextToSpeech.SUCCESS
        if (!ttsReady) return
        tts.language = Locale.getDefault()
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) { if (utteranceId == LAST) ttsDone() }
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) { if (utteranceId == LAST) ttsDone() }
            override fun onStop(utteranceId: String?, interrupted: Boolean) { if (utteranceId == LAST) ttsDone() }
        })
    }

    private fun ttsDone() = activity.js("window.KIEAndroidEvents && KIEAndroidEvents.ttsDone && KIEAndroidEvents.ttsDone()")

    private fun svc(): KieAccessibilityService? = KieAccessibilityService.instance

    private fun err(msg: String) = JSONObject().put("ok", false).put("error", msg).toString()

    // ---------------- info ----------------
    @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface fun accessibilityEnabled(): Boolean = svc() != null

    @JavascriptInterface fun openAccessibilitySettings() {
        activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** Asks for the optional permissions phone control uses (calls, notifications). */
    @JavascriptInterface fun requestPermissions() {
        val perms = mutableListOf(Manifest.permission.CALL_PHONE, Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) perms.add(Manifest.permission.POST_NOTIFICATIONS)
        activity.runOnUiThread { activity.requestPermissions(perms.toTypedArray(), MainActivity.REQ_PHONE) }
    }

    @JavascriptInterface fun setAppUrl(url: String) = activity.setAppUrl(url)

    // ---------------- phone control ----------------
    /** The current screen: {app, width, height, elements:[{text, desc, id, cls, click, edit, scroll, x, y}]} */
    @JavascriptInterface fun screen(): String {
        val s = svc() ?: return JSONObject().put("error", "Phone control is off. Turn on KIE in Settings → Accessibility.").toString()
        return try { s.dumpScreen().toString() } catch (e: Exception) {
            JSONObject().put("error", "Couldn't read the screen: ${e.message}").toString()
        }
    }

    /** Run one action, e.g. {"type":"tap","x":100,"y":200}. Returns {ok, result | error}. */
    @JavascriptInterface fun act(json: String): String {
        val s = svc() ?: return err("Phone control is off. Turn on KIE in Settings → Accessibility.")
        return try {
            JSONObject().put("ok", true).put("result", s.perform(JSONObject(json))).toString()
        } catch (e: Exception) {
            err(e.message ?: e.javaClass.simpleName)
        }
    }

    /** Small "KIE is working · Stop" bar shown over other apps during a task ("" hides it). */
    @JavascriptInterface fun status(text: String) { svc()?.showStatus(text) }

    /** Approve/deny card shown over the current app. Answer arrives via KIEAndroidEvents.confirmResult(id, ok). */
    @JavascriptInterface fun confirm(id: String, action: String, reason: String) {
        val s = svc()
        if (s == null) { activity.js("KIEAndroidEvents.confirmResult(${JSONObject.quote(id)}, false)"); return }
        s.showConfirm(action, reason) { ok -> activity.js("KIEAndroidEvents.confirmResult(${JSONObject.quote(id)}, $ok)") }
    }

    @JavascriptInterface fun dismissConfirm() { svc()?.hideConfirm() }

    @JavascriptInterface fun taskStarted(goal: String) {
        try {
            val i = Intent(activity, TaskService::class.java).putExtra("goal", goal)
            if (Build.VERSION.SDK_INT >= 26) activity.startForegroundService(i) else activity.startService(i)
        } catch (_: Exception) { /* the task still runs; the notification is optional */ }
    }

    @JavascriptInterface fun taskEnded() {
        try { activity.stopService(Intent(activity, TaskService::class.java)) } catch (_: Exception) { }
    }

    /** Bring KIE back on screen (e.g. to show the result or ask a question). */
    @JavascriptInterface fun bringToFront() {
        val i = Intent(activity, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
        try { (svc() ?: activity).startActivity(i) } catch (_: Exception) { }
    }

    /** Hide KIE again so the task can continue in the app behind it. */
    @JavascriptInterface fun sendToBack() { activity.runOnUiThread { activity.moveTaskToBack(true) } }

    // ---------------- speech ----------------
    @JavascriptInterface fun speak(text: String, rate: Float) {
        if (!ttsReady) { ttsDone(); return }
        tts.setSpeechRate(rate)
        val max = TextToSpeech.getMaxSpeechInputLength() - 10
        val parts = text.chunked(max)
        parts.forEachIndexed { i, part ->
            tts.speak(part, if (i == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, null,
                if (i == parts.lastIndex) LAST else "p$i")
        }
    }

    @JavascriptInterface fun stopSpeaking() { if (ttsReady) tts.stop() }

    fun shutdown() { try { tts.shutdown() } catch (_: Exception) { } }

    companion object { private const val LAST = "kie-last" }
}
