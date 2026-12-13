package ai.kie.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText

/** The KIE app: the KIE web app in a full-screen WebView, plus native phone control (see KieBridge). */
class MainActivity : Activity() {

    lateinit var web: WebView
    private lateinit var bridge: KieBridge
    private var pendingPermission: PermissionRequest? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var shownUrlDialog = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        instance = this
        web = WebView(this)
        web.setBackgroundColor(Color.parseColor("#14161A"))
        setContentView(web)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString KIEAndroid/${BuildConfig.VERSION_NAME}"
        }
        bridge = KieBridge(this)
        web.addJavascriptInterface(bridge, "KIEAndroid")

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == Uri.parse(appUrl()).host) return false
                // Links to other sites open in the browser / the right app.
                try { startActivity(Intent(Intent.ACTION_VIEW, url)) } catch (_: Exception) { }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame && !shownUrlDialog) {
                    shownUrlDialog = true
                    askForUrl("Couldn't open ${appUrl()}\n(${error.description}).\n\nCheck your internet, or enter your KIE web address:")
                }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            // Microphone for voice input.
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(request.resources)
                    } else {
                        pendingPermission = request
                        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
                    }
                }
            }

            // File / image uploads.
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), REQ_FILE)
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }
        }

        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl(appUrl())
    }

    fun appUrl(): String =
        getSharedPreferences("kie", MODE_PRIVATE).getString("url", null) ?: BuildConfig.KIE_URL

    fun setAppUrl(url: String) {
        var u = url.trim()
        if (u.isEmpty()) return
        if (!u.startsWith("http")) u = "https://$u"
        getSharedPreferences("kie", MODE_PRIVATE).edit().putString("url", u).apply()
        runOnUiThread { shownUrlDialog = false; web.loadUrl(u) }
    }

    private fun askForUrl(message: String) {
        val input = EditText(this).apply { setText(appUrl()); setSingleLine() }
        AlertDialog.Builder(this)
            .setTitle("KIE web address")
            .setMessage(message)
            .setView(input)
            .setPositiveButton("Open") { _, _ -> setAppUrl(input.text.toString()) }
            .setNegativeButton("Retry") { _, _ -> shownUrlDialog = false; web.reload() }
            .show()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_MIC) {
            val req = pendingPermission ?: return
            pendingPermission = null
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) req.grant(req.resources) else req.deny()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_FILE) {
            fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileCallback = null
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    // Note: we deliberately don't pause the WebView in onPause, so a phone task keeps running
    // while KIE operates other apps.

    override fun onDestroy() {
        bridge.shutdown()
        if (instance === this) instance = null
        super.onDestroy()
    }

    fun js(code: String) = runOnUiThread { web.evaluateJavascript(code, null) }

    companion object {
        @Volatile var instance: MainActivity? = null
        private const val REQ_MIC = 1
        private const val REQ_FILE = 2
        const val REQ_PHONE = 3
    }
}
