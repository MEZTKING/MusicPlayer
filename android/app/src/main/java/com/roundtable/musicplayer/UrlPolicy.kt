/*
 * The Android shell's link rule, kept apart from MainActivity so it is plain
 * Kotlin that a JVM unit test can run (UrlPolicyTest) with no phone.
 *
 * Every address the WebView is asked to open gets exactly one of three answers:
 *
 *  - ALLOW_APP      the bundled player itself: the page MainActivity loads, and
 *                   only that page (same origin, path /assets/index.html, no
 *                   extra query or fragment that would ask WebViewAssetLoader
 *                   for a different file);
 *  - OPEN_EXTERNAL  every other https: address, handed to the phone's browser;
 *                   the appassets host included, because it is not a real
 *                   website and anything else there is not app content;
 *  - BLOCK          everything else (http:, mailto:, javascript:, data:,
 *                   file:, intent:, broken addresses).
 *
 * java.net.URI is used rather than android.net.Uri, because android.net.Uri is
 * only a stub in local unit tests.
 */

package com.roundtable.musicplayer

import java.net.URI
import java.util.Locale

object UrlPolicy {

    enum class Decision { ALLOW_APP, OPEN_EXTERNAL, BLOCK }

    /** The bundled origin MainActivity.WEB_APP_URL is served from. */
    const val APP_HOST = "appassets.androidplatform.net"

    /** The WebViewAssetLoader route that holds the synced web player. */
    const val APP_PATH_PREFIX = "/assets/"

    /** The page MainActivity loads, and the only in-app address. */
    const val APP_PAGE_PATH = "/assets/index.html"

    fun decide(url: String?): Decision {
        if (url == null || url.isBlank()) {
            return Decision.BLOCK
        }
        val uri = parse(url.trim()) ?: return Decision.BLOCK
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "https") {
            return Decision.BLOCK
        }
        if (isBundledApp(uri)) return Decision.ALLOW_APP
        return Decision.OPEN_EXTERNAL
    }

    /**
     * True only for the page MainActivity loads: the bundled origin, default
     * port, no user info, no query or fragment, exactly APP_PAGE_PATH.
     */
    private fun isBundledApp(uri: URI): Boolean {
        if (uri.rawUserInfo != null) return false
        if (uri.port != -1 && uri.port != 443) return false
        if (uri.rawQuery != null || uri.rawFragment != null) return false
        val host = uri.host?.lowercase(Locale.ROOT) ?: return false
        if (host != APP_HOST) return false
        val path = uri.path ?: return false
        return path == APP_PAGE_PATH
    }

    private fun parse(text: String): URI? = try {
        URI(text)
    } catch (error: Exception) {
        null
    }
}
