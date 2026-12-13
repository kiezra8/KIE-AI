package ai.kie.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.MediaStore
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * KIE phone control. Turned on by the user in Settings → Accessibility.
 * Reads the screen and performs taps, typing, swipes and shortcuts for the on-phone agent.
 * It does nothing on its own: it only acts when the KIE app asks during a task.
 */
class KieAccessibilityService : AccessibilityService() {

    private val main = Handler(Looper.getMainLooper())
    private lateinit var wm: WindowManager
    private var statusView: View? = null
    private var statusText: TextView? = null
    private var confirmView: View? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        instance = this
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        main.post { hideStatusNow(); hideConfirmNow() }
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    // ======================= reading the screen =======================
    fun dumpScreen(): JSONObject {
        val dm = resources.displayMetrics
        val out = JSONObject().put("width", dm.widthPixels).put("height", dm.heightPixels)
        val root = rootInActiveWindow ?: return out.put("app", "unknown").put("elements", JSONArray())
        out.put("app", root.packageName?.toString() ?: "unknown")
        val els = JSONArray()
        walk(root, els, 0)
        return out.put("elements", els)
    }

    private fun walk(n: AccessibilityNodeInfo?, out: JSONArray, depth: Int) {
        if (n == null || out.length() >= 150 || depth > 40) return
        if (n.isVisibleToUser) {
            val r = Rect()
            n.getBoundsInScreen(r)
            val text = n.text?.toString()?.trim().orEmpty()
            val desc = n.contentDescription?.toString()?.trim().orEmpty()
            val id = n.viewIdResourceName?.substringAfterLast('/').orEmpty()
            val cls = n.className?.toString()?.substringAfterLast('.').orEmpty()
            val click = n.isClickable || n.isLongClickable
            val edit = n.isEditable
            val scroll = n.isScrollable
            if (r.width() > 1 && r.height() > 1 && (text.isNotEmpty() || desc.isNotEmpty() || edit || scroll || (click && id.isNotEmpty()))) {
                val o = JSONObject()
                    .put("text", text.take(90)).put("desc", desc.take(90)).put("id", id).put("cls", cls)
                    .put("click", click).put("edit", edit).put("scroll", scroll)
                    .put("x", r.centerX()).put("y", r.centerY())
                if (n.isCheckable) o.put("checked", n.isChecked)
                if (n.isFocused) o.put("focused", true)
                out.put(o)
            }
        }
        for (i in 0 until n.childCount) walk(n.getChild(i), out, depth + 1)
    }

    // ======================= actions =======================
    fun perform(a: JSONObject): String {
        return when (val type = a.optString("type")) {
            "tap" -> { tap(a.getInt("x").toFloat(), a.getInt("y").toFloat(), 60); "tapped (${a.getInt("x")},${a.getInt("y")})" }
            "long_press" -> { tap(a.getInt("x").toFloat(), a.getInt("y").toFloat(), 900); "long-pressed" }
            "type" -> {
                if (a.has("x") && a.has("y")) { tap(a.getInt("x").toFloat(), a.getInt("y").toFloat(), 60); SystemClock.sleep(500) }
                val r = typeText(a.optString("text"))
                if (a.optBoolean("enter")) pressEnter()
                r
            }
            "swipe" -> swipe(a.optString("direction", "up"))
            "key" -> key(a.optString("key"))
            "open_app" -> openApp(a.optString("name"))
            "open_url" -> {
                val url = a.optString("url")
                if (!Regex("^(https?|geo|tel|mailto):").containsMatchIn(url)) throw IllegalArgumentException("only http(s), geo, tel and mailto links are allowed")
                launch(Intent(Intent.ACTION_VIEW, Uri.parse(url))); "opened link"
            }
            "call" -> {
                val num = a.optString("number").replace(Regex("[^0-9+*#]"), "")
                val canCall = checkSelfPermission(android.Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
                launch(Intent(if (canCall) Intent.ACTION_CALL else Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(num))))
                if (canCall) "calling $num" else "opened the dialer with $num (tap the call button)"
            }
            "sms" -> {
                val num = a.optString("number").replace(Regex("[^0-9+]"), "")
                launch(Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:$num")).putExtra("sms_body", a.optString("text")))
                "opened SMS compose screen (tap Send to send)"
            }
            "alarm" -> {
                val h = a.optInt("hour", 7); val m = a.optInt("minute", 0)
                launch(Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, h).putExtra(AlarmClock.EXTRA_MINUTES, m)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, a.optString("label", "KIE alarm"))
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, true))
                "alarm set for %02d:%02d".format(h, m)
            }
            "wait" -> { SystemClock.sleep((a.optDouble("seconds", 2.0).coerceIn(0.0, 10.0) * 1000).toLong()); "waited" }
            else -> throw IllegalArgumentException("unknown action '$type'")
        }
    }

    private fun gesture(path: Path, durationMs: Long): Boolean {
        val latch = CountDownLatch(1)
        var ok = false
        val g = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build()
        // Our own overlays must not catch the touch.
        runOnMain { statusView?.visibility = View.GONE }
        val sent = dispatchGesture(g, object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) { ok = true; latch.countDown() }
            override fun onCancelled(gestureDescription: GestureDescription?) { latch.countDown() }
        }, null)
        if (sent) latch.await(durationMs + 3000, TimeUnit.MILLISECONDS)
        main.postDelayed({ statusView?.visibility = View.VISIBLE }, 350)
        if (!sent || !ok) throw IllegalStateException("the touch couldn't be performed")
        return true
    }

    private fun tap(x: Float, y: Float, ms: Long) = gesture(Path().apply { moveTo(x, y) }, ms)

    private fun swipe(dir: String): String {
        val dm = resources.displayMetrics
        val w = dm.widthPixels.toFloat(); val h = dm.heightPixels.toFloat()
        val p = Path()
        when (dir) {
            "up" -> { p.moveTo(w / 2, h * 0.75f); p.lineTo(w / 2, h * 0.30f) }
            "down" -> { p.moveTo(w / 2, h * 0.30f); p.lineTo(w / 2, h * 0.75f) }
            "left" -> { p.moveTo(w * 0.85f, h / 2); p.lineTo(w * 0.15f, h / 2) }
            "right" -> { p.moveTo(w * 0.15f, h / 2); p.lineTo(w * 0.85f, h / 2) }
            else -> throw IllegalArgumentException("direction must be up/down/left/right")
        }
        gesture(p, 350)
        return "swiped $dir"
    }

    private fun focusedInput(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.let { if (it.isEditable) return it }
        return findFirst(root) { it.isEditable && it.isVisibleToUser }
    }

    private fun findFirst(n: AccessibilityNodeInfo?, pred: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (n == null) return null
        if (pred(n)) return n
        for (i in 0 until n.childCount) findFirst(n.getChild(i), pred)?.let { return it }
        return null
    }

    private fun typeText(text: String): String {
        val node = focusedInput() ?: throw IllegalStateException("no text field is selected: tap a text field first")
        val existing = if (node.isShowingHintText) "" else node.text?.toString().orEmpty()
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, existing + text) }
        if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) throw IllegalStateException("couldn't type into that field")
        return "typed text"
    }

    private fun pressEnter() {
        val node = focusedInput()
        if (Build.VERSION.SDK_INT >= 30 && node != null &&
            node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) return
        throw IllegalStateException("couldn't press Enter here: tap the send/search button instead")
    }

    private fun key(k: String): String {
        val audio = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        when (k.lowercase()) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "quick_settings" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
            "lock" -> if (Build.VERSION.SDK_INT >= 28) performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
            "enter" -> pressEnter()
            "delete" -> {
                val n = focusedInput() ?: throw IllegalStateException("no text field is selected")
                val t = if (n.isShowingHintText) "" else n.text?.toString().orEmpty()
                val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, t.dropLast(1)) }
                n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            }
            "volume_up" -> audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
            "volume_down" -> audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
            "mute" -> audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_TOGGLE_MUTE, AudioManager.FLAG_SHOW_UI)
            "play_pause" -> media(audio, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)
            "next" -> media(audio, KeyEvent.KEYCODE_MEDIA_NEXT)
            "previous" -> media(audio, KeyEvent.KEYCODE_MEDIA_PREVIOUS)
            else -> throw IllegalArgumentException("unknown key $k")
        }
        return "pressed $k"
    }

    private fun media(audio: AudioManager, code: Int) {
        audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
        audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
    }

    private fun launch(i: Intent) {
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        startActivity(i)   // allowed from an accessibility service even when KIE is in the background
    }

    private val shortcuts = mapOf(
        "camera" to { Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA) },
        "phone" to { Intent(Intent.ACTION_DIAL) },
        "dialer" to { Intent(Intent.ACTION_DIAL) },
        "messages" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_MESSAGING) },
        "sms" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_MESSAGING) },
        "browser" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_BROWSER) },
        "music" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_MUSIC) },
        "email" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_EMAIL) },
        "gallery" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_GALLERY) },
        "contacts" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_CONTACTS) },
        "calendar" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_CALENDAR) },
        "maps" to { Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_MAPS) },
        "settings" to { Intent(android.provider.Settings.ACTION_SETTINGS) },
        "wifi" to { Intent(android.provider.Settings.ACTION_WIFI_SETTINGS) },
        "bluetooth" to { Intent(android.provider.Settings.ACTION_BLUETOOTH_SETTINGS) },
    )

    /** Find an installed app by the name shown under its icon ("WhatsApp", "YouTube"…). */
    private fun openApp(name: String): String {
        val q = name.lowercase().trim()
        val pm = packageManager
        val apps = pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
        val squash = { s: String -> s.lowercase().replace(Regex("[^\\p{L}\\p{N}]"), "") }
        val sq = squash(q)
        val scored = apps.mapNotNull { ri ->
            val label = ri.loadLabel(pm).toString()
            val l = squash(label); val pkg = ri.activityInfo.packageName.lowercase()
            val score = when {
                l == sq || pkg == q -> 3
                l.startsWith(sq) -> 2
                sq.length >= 3 && (l.contains(sq) || pkg.replace(".", "").contains(sq)) -> 1
                else -> 0
            }
            if (score > 0) Triple(score, label, ri.activityInfo.packageName) else null
        }.sortedWith(compareByDescending<Triple<Int, String, String>> { it.first }.thenBy { it.second.length })
        val best = scored.firstOrNull()
        if (best != null && (best.first >= 2 || shortcuts[q] == null)) {
            val i = pm.getLaunchIntentForPackage(best.third) ?: throw IllegalStateException("${best.second} can't be opened")
            launch(i)
            return "opened ${best.second}"
        }
        shortcuts[q]?.let { launch(it()); return "opened $name" }
        throw IllegalArgumentException("couldn't find an app called '$name' (try the name shown under its icon)")
    }

    // ======================= overlays (shown on top of other apps) =======================
    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else {
            val latch = CountDownLatch(1)
            main.post { try { block() } finally { latch.countDown() } }
            latch.await(2, TimeUnit.SECONDS)
        }
    }

    private fun card(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(14), dp(10), dp(14), dp(10))
        background = GradientDrawable().apply { setColor(Color.parseColor("#F01B1E23")); cornerRadius = dp(16).toFloat(); setStroke(dp(1), Color.parseColor("#5B8CFF")) }
        elevation = dp(8).toFloat()
    }

    private fun overlayParams(gravity: Int, focusable: Boolean) = WindowManager.LayoutParams(
        WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        (if (focusable) 0 else WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT
    ).apply { this.gravity = gravity; x = 0; y = dp(36); horizontalMargin = 0.03f }

    fun showStatus(text: String) = main.post {
        if (text.isEmpty()) { hideStatusNow(); return@post }
        if (statusView == null) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(14), dp(6), dp(6), dp(6))
                background = GradientDrawable().apply { setColor(Color.parseColor("#E61B1E23")); cornerRadius = dp(22).toFloat() }
            }
            val tv = TextView(this).apply { setTextColor(Color.WHITE); textSize = 13f; maxLines = 1; layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f) }
            val stop = Button(this).apply {
                setText("■ Stop"); setTextColor(Color.WHITE); textSize = 12f; isAllCaps = false
                background = GradientDrawable().apply { setColor(Color.parseColor("#FF5D6C")); cornerRadius = dp(18).toFloat() }
                setOnClickListener { MainActivity.instance?.js("window.KIEAndroidEvents && KIEAndroidEvents.stop && KIEAndroidEvents.stop()"); hideStatusNow() }
            }
            row.addView(tv); row.addView(stop, LinearLayout.LayoutParams(dp(84), dp(38)))
            statusText = tv; statusView = row
            try { wm.addView(row, overlayParams(Gravity.TOP, false)) } catch (_: Exception) { statusView = null }
        }
        statusText?.text = text
    }

    private fun hideStatusNow() {
        statusView?.let { try { wm.removeView(it) } catch (_: Exception) { } }
        statusView = null; statusText = null
    }

    fun showConfirm(action: String, reason: String, done: (Boolean) -> Unit) = main.post {
        hideConfirmNow()
        val c = card()
        c.addView(TextView(this).apply { setText("KIE wants to:"); setTextColor(Color.parseColor("#9AA1AB")); textSize = 13f })
        c.addView(TextView(this).apply { setText(action); setTextColor(Color.WHITE); textSize = 17f; setPadding(0, dp(2), 0, dp(2)) })
        if (reason.isNotEmpty()) c.addView(TextView(this).apply { setText(reason); setTextColor(Color.parseColor("#F5B94A")); textSize = 13f })
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END; setPadding(0, dp(8), 0, 0) }
        fun btn(label: String, color: String, ok: Boolean) = Button(this).apply {
            setText(label); setTextColor(Color.WHITE); isAllCaps = false
            background = GradientDrawable().apply { setColor(Color.parseColor(color)); cornerRadius = dp(12).toFloat() }
            setOnClickListener { hideConfirmNow(); done(ok) }
        }
        row.addView(btn("✕ Deny", "#3A2D33", false), LinearLayout.LayoutParams(dp(110), dp(44)).apply { marginEnd = dp(10) })
        row.addView(btn("✓ Approve", "#5B8CFF", true), LinearLayout.LayoutParams(dp(120), dp(44)))
        c.addView(row)
        confirmView = c
        try { wm.addView(c, overlayParams(Gravity.BOTTOM, false).apply { y = dp(90) }) } catch (_: Exception) { confirmView = null; done(false) }
    }

    fun hideConfirm() = main.post { hideConfirmNow() }

    private fun hideConfirmNow() {
        confirmView?.let { try { wm.removeView(it) } catch (_: Exception) { } }
        confirmView = null
    }

    companion object {
        @Volatile var instance: KieAccessibilityService? = null
    }
}
