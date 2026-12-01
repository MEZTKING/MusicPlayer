/*
 * The whole Android wrapper: one androidx.activity.ComponentActivity that
 * builds a WebView in code (no XML layouts, no AppCompat, no Compose) and
 * serves the untouched web player from this APK's assets.
 *
 * The web app is never forked here. scripts/sync-web.js copies index.html plus
 * the whole css/, design/, fonts/ and js/ trees into this module's assets
 * directory at build time (android/app/src/main/assets/ is a generated,
 * gitignored copy), and androidx.webkit's WebViewAssetLoader serves that copy
 * at https://appassets.androidplatform.net/assets/. Serving it from that origin
 * instead of a file: URL is what keeps IndexedDB (the saved library) and
 * localStorage (the saved settings) working exactly as they do in the browser.
 *
 * The one native behaviour the page cannot provide itself is the file input:
 * the phone's picker. onShowFileChooser hands the page's accept list and
 * multiple flag to the system through FileChooserParams.createIntent() (the
 * folder input shares the same accept/multiple markup, so it opens the same
 * multi-audio picker) and reads the result back with parseResult(), which
 * returns one Uri and a clip-data multi selection alike. No hand-built intent,
 * no isMultiple(). Every path — pick, cancel, launch failure, a superseded
 * request — resolves the pending callback exactly once.
 *
 * The other native behaviour is the system Back gesture: Back closes the play
 * queue panel when it is open (the page owns that panel) and only otherwise
 * leaves the app, so one Back press never throws away a queue the user is
 * looking at.
 */

package com.roundtable.musicplayer

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.res.AssetManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.util.TypedValue
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.Locale

class MainActivity : ComponentActivity() {

    /** The one and only view: built in code, never inflated from XML. */
    private lateinit var webView: WebView

    /**
     * The picker callback awaiting the current request, or null. At most one is
     * pending at a time; a request that supersedes it resolves the old callback
     * with null first, so no page input is ever left hanging on a lost
     * callback.
     */
    private var pendingFileChooser: ValueCallback<Array<Uri>>? = null

    /** Launches the system picker and hands its result back to the page. */
    private val fileChooserLauncher: ActivityResultLauncher<Intent> =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            onPickerResult(result.resultCode, result.data)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) {
            // Chrome DevTools can only attach to a debuggable WebView, which the
            // device smoke needs; it is never enabled in a release build.
            WebView.setWebContentsDebuggingEnabled(true)
        }
        webView = buildWebView()
        setContentView(webView)
        registerSystemBackHandler()
        Log.i(TAG, "loading $WEB_APP_URL")
        webView.loadUrl(WEB_APP_URL)
    }

    override fun onDestroy() {
        // Never leave a page input waiting on a callback this activity can no
        // longer deliver (the documented cancel path for a destroyed activity).
        resolvePendingFileChooser(null)
        super.onDestroy()
    }

    /**
     * System Back: first closes the play queue panel if the page has it open,
     * and only otherwise leaves the app.
     *
     * The queue panel belongs to the page (it is the same panel the browser
     * build shows), so the wrapper asks the page instead of guessing: a tiny
     * script closes the panel only when it is open and reports whether it did.
     * The page's own public API is used — no copy of the page's logic lives
     * here, and the web app is not modified. Anything other than a literal
     * `true` (no page yet, page not initialised, script failure) leaves the
     * app, so Back can never get stuck doing nothing.
     */
    private fun registerSystemBackHandler() {
        onBackPressedDispatcher.addCallback(this) {
            webView.evaluateJavascript(BACK_SCRIPT) { handled ->
                if (handled != "true") {
                    finish()
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildWebView(): WebView {
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler(ASSETS_PREFIX, WebAppPathHandler(assets))
            .build()

        val view = WebView(this)
        view.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        // The app keeps its library in IndexedDB and its settings in
        // localStorage, so the WebView needs DOM storage on a real origin —
        // which is exactly why the assets are served over appassets https.
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        // The WebView paints its own (white) background until the page has
        // painted; give it the theme's window colour so launching in dark mode
        // never flashes white.
        val windowBackground = TypedValue()
        if (theme.resolveAttribute(android.R.attr.windowBackground, windowBackground, true) &&
            windowBackground.type >= TypedValue.TYPE_FIRST_COLOR_INT &&
            windowBackground.type <= TypedValue.TYPE_LAST_COLOR_INT
        ) {
            view.setBackgroundColor(windowBackground.data)
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean = openSystemPicker(callback, params)
        }
        fitInsideSystemBars(view)
        return view
    }

    /**
     * Keeps the page inside the status and navigation bars.
     *
     * Android 15 draws every app that targets SDK 35 edge to edge, so without
     * this the page header would sit under the clock and the fixed player bar
     * under the gesture bar. The system-bar insets are applied as padding on the
     * WebView and left unconsumed, so the window keeps its normal behaviour for
     * the keyboard.
     */
    private fun fitInsideSystemBars(view: WebView) {
        view.setOnApplyWindowInsetsListener { target, insets ->
            val edges = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                intArrayOf(bars.left, bars.top, bars.right, bars.bottom)
            } else {
                legacySystemBarInsets(insets)
            }
            target.setPadding(edges[0], edges[1], edges[2], edges[3])
            insets
        }
    }

    /** System-bar insets below API 30, where the typed accessors do not exist. */
    @Suppress("DEPRECATION")
    private fun legacySystemBarInsets(insets: WindowInsets): IntArray = intArrayOf(
        insets.systemWindowInsetLeft,
        insets.systemWindowInsetTop,
        insets.systemWindowInsetRight,
        insets.systemWindowInsetBottom
    )

    /**
     * Shows the phone's picker for a page <input type="file">. The intent comes
     * from createIntent(), which already carries the page's audio accept list
     * and its multiple flag; the result is read back with parseResult().
     */
    private fun openSystemPicker(
        callback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams
    ): Boolean {
        // A second request while one is pending must not drop the first page
        // callback: resolve it now, then remember the new one.
        resolvePendingFileChooser(null)
        return try {
            val picker = params.createIntent()
            Log.i(TAG, "onShowFileChooser: opening the system file picker")
            pendingFileChooser = callback
            fileChooserLauncher.launch(picker)
            true
        } catch (error: Exception) {
            Log.w(TAG, "onShowFileChooser: no picker to launch", error)
            // No picker to show, so the page input is reset with
            // onReceiveValue(null) — exactly once, whichever call failed.
            if (pendingFileChooser === callback) {
                // launch() failed after the callback was stored: drop it here.
                resolvePendingFileChooser(null)
            } else {
                // createIntent() itself failed, so the callback was never
                // stored and no other path can ever resolve it.
                pendingFileChooser = null
                callback.onReceiveValue(null)
            }
            // The WebView treats the request as unhandled.
            false
        }
    }

    /** Parses the picker result and resolves the pending callback exactly once. */
    private fun onPickerResult(resultCode: Int, data: Intent?) {
        val picked = try {
            if (resultCode == Activity.RESULT_OK) {
                WebChromeClient.FileChooserParams.parseResult(resultCode, data)
            } else {
                null
            }
        } catch (error: Exception) {
            Log.w(TAG, "failed to read the picker result", error)
            null
        }
        resolvePendingFileChooser(picked)
    }

    /**
     * Resolves the pending callback (if any) exactly once and clears it. Every
     * picker path funnels through here: a real selection, a cancellation (a
     * back press included), a parse failure and a superseded request.
     */
    private fun resolvePendingFileChooser(uris: Array<Uri>?) {
        val callback = pendingFileChooser
        pendingFileChooser = null
        callback?.onReceiveValue(uris)
    }

    companion object {
        private const val TAG = "MusicPlayer"

        /**
         * The whole APK assets directory is the web app, so this is the only
         * URL the wrapper ever loads — the appassets origin, over https.
         */
        const val WEB_APP_URL = "https://appassets.androidplatform.net/assets/index.html"

        /** The WebViewAssetLoader route that serves those assets. */
        private const val ASSETS_PREFIX = "/assets/"

        /**
         * The Back script: closes the queue panel through the page's own public
         * API (`MusicPlayerApp.isQueuePanelOpen/setQueuePanelOpen`) and returns
         * true only when it actually closed it. Wrapped in an IIFE so the
         * WebView hands back one JSON value ("true"/"false"/"null").
         */
        private const val BACK_SCRIPT = """(function () {
  var app = window.MusicPlayerApp;
  if (!app) { return false; }
  if (typeof app.isQueuePanelOpen !== 'function') { return false; }
  if (typeof app.setQueuePanelOpen !== 'function') { return false; }
  if (!app.isQueuePanelOpen()) { return false; }
  app.setQueuePanelOpen(false);
  return true;
})()"""
    }
}

/**
 * Serves the synced web app (this APK's assets) on the appassets origin.
 *
 * Content types come from an explicit map because Android's own MimeTypeMap has
 * no entry for .woff2 — the fonts the app ships — and a font handed over as
 * application/octet-stream is refused by WebView; anything unmapped falls back
 * to the system map and then to application/octet-stream. A missing path
 * answers with a real 404 response: never a crash, and never null, which
 * would let the WebView fall through to a live network request against
 * appassets.androidplatform.net.
 */
private class WebAppPathHandler(private val assets: AssetManager) : WebViewAssetLoader.PathHandler {

    override fun handle(path: String): WebResourceResponse? {
        // The loader hands over the URL suffix below the prefix; trim
        // defensively in case it ever arrives with a leading slash.
        val assetPath = path.trimStart('/')
        if (assetPath.isEmpty()) {
            return notFound()
        }
        return try {
            val stream = assets.open(assetPath)
            WebResourceResponse(mimeTypeFor(assetPath), "utf-8", stream)
        } catch (error: IOException) {
            Log.w(TAG, "no APK asset for \"$assetPath\"; answering 404")
            notFound()
        }
    }

    private fun mimeTypeFor(path: String): String {
        val extension = path.substringAfterLast('.', "").lowercase(Locale.US)
        WEB_MIME_TYPES[extension]?.let { return it }
        val systemType = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
        return systemType ?: "application/octet-stream"
    }

    private fun notFound(): WebResourceResponse = WebResourceResponse(
        "text/plain", "utf-8", HTTP_NOT_FOUND, "Not Found",
        emptyMap(), ByteArrayInputStream(ByteArray(0))
    )

    private companion object {
        private const val TAG = "MusicPlayer"
        private const val HTTP_NOT_FOUND = 404

        /**
         * Explicit content types for the copied web app, keyed by extension.
         * The web sources contain html/css/js, woff2/woff/otf/ttf fonts, svg
         * art, and the licence/readme texts (txt, md).
         */
        private val WEB_MIME_TYPES = mapOf(
            "html" to "text/html",
            "css" to "text/css",
            "js" to "text/javascript",
            "mjs" to "text/javascript",
            "woff2" to "font/woff2",
            "woff" to "font/woff",
            "otf" to "font/otf",
            "ttf" to "font/ttf",
            "svg" to "image/svg+xml",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "txt" to "text/plain",
            "md" to "text/markdown"
        )
    }
}
