package com.sreesh.ezhuthu

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.File
import java.io.FileOutputStream

class MainActivity : Activity() {
    companion object {
        private const val HOST = "appassets.ezhuthu"
        private const val REQ_MIC = 1
        private const val REQ_STORAGE = 2
    }

    private lateinit var web: WebView
    private var offline: OfflineAsr? = null
    private var pendingWebPermission: PermissionRequest? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        @Suppress("DEPRECATION") run {
            window.statusBarColor = Color.BLACK
            window.navigationBarColor = Color.BLACK
        }

        web = WebView(this)
        web.setBackgroundColor(Color.BLACK)
        setContentView(web)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            textZoom = 100
        }

        web.addJavascriptInterface(Bridge(), "AndroidBridge")
        // The offline engine is only offered when the model is inside the APK.
        val hasModel = try { assets.open("ml/tokens.txt").close(); true } catch (e: Exception) { false }
        if (hasModel) {
            offline = OfflineAsr(assets, web).also { web.addJavascriptInterface(it, "OfflineAsr") }
        }

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, req: WebResourceRequest): WebResourceResponse? {
                val u = req.url
                if (u.host != HOST) return null
                var path = u.path ?: "/index.html"
                if (path == "/" || path.isEmpty()) path = "/index.html"
                return try {
                    val r = WebResourceResponse(mime(path), "utf-8", assets.open("web$path"))
                    r.responseHeaders = mapOf("Cache-Control" to "no-cache", "Access-Control-Allow-Origin" to "*")
                    r
                } catch (e: Exception) {
                    WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null)
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                if (req.url.host == HOST) return false
                try { startActivity(Intent(Intent.ACTION_VIEW, req.url)) } catch (_: Exception) {}
                return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE !in request.resources) { request.deny(); return@runOnUiThread }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    } else {
                        pendingWebPermission = request
                        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
                    }
                }
            }
        }

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
        }
        web.loadUrl("https://$HOST/index.html")
        if (intent.getBooleanExtra("selftest", false)) offline?.selfTest()
    }

    private fun mime(p: String) = when {
        p.endsWith(".html") -> "text/html"
        p.endsWith(".js") -> "application/javascript"
        p.endsWith(".css") -> "text/css"
        p.endsWith(".png") -> "image/png"
        p.endsWith(".svg") -> "image/svg+xml"
        p.endsWith(".json") -> "application/json"
        else -> "application/octet-stream"
    }

    override fun onRequestPermissionsResult(code: Int, perms: Array<out String>, results: IntArray) {
        if (code == REQ_MIC) {
            pendingWebPermission?.let {
                if (results.isNotEmpty() && results[0] == PackageManager.PERMISSION_GRANTED)
                    it.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else it.deny()
            }
            pendingWebPermission = null
        }
    }

    @Deprecated("Back handling for a WebView page")
    override fun onBackPressed() {
        web.evaluateJavascript("(window.ezBack && window.ezBack()) ? 1 : 0") { v ->
            if (v != "1") moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        offline?.release()
        web.destroy()
        super.onDestroy()
    }

    /** Called from the page: save files to Downloads and share text. */
    inner class Bridge {
        @JavascriptInterface
        fun saveFile(name: String, mimeType: String, base64: String): String = try {
            val data = Base64.decode(base64, Base64.DEFAULT)
            if (Build.VERSION.SDK_INT >= 29) {
                val v = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Ezhuthu")
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v)
                    ?: throw IllegalStateException("could not create the file")
                contentResolver.openOutputStream(uri)!!.use { it.write(data) }
                offerOpen(uri, mimeType)
                "Saved to Download/Ezhuthu/$name"
            } else if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread { requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), REQ_STORAGE) }
                "Allow storage access, then tap save again"
            } else {
                @Suppress("DEPRECATION")
                val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Ezhuthu")
                dir.mkdirs()
                FileOutputStream(File(dir, name)).use { it.write(data) }
                "Saved to Download/Ezhuthu/$name"
            }
        } catch (e: Exception) {
            "Save failed: ${e.message}"
        }

        @JavascriptInterface
        fun shareText(text: String, subject: String) {
            runOnUiThread {
                val i = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, subject)
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                try { startActivity(Intent.createChooser(i, "Share transcript")) } catch (_: Exception) {}
            }
        }
    }

    private fun offerOpen(uri: Uri, mimeType: String) {
        runOnUiThread {
            val i = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try { startActivity(Intent.createChooser(i, "Saved. Open or send it with…")) } catch (_: Exception) {}
        }
    }
}
