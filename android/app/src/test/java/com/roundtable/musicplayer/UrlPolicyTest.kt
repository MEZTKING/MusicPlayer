package com.roundtable.musicplayer

import com.roundtable.musicplayer.UrlPolicy.Decision
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Runs the real link rule on the JVM (npm run verify:android, wherever the
 * Android SDK is installed).
 */
class UrlPolicyTest {

    /** The address MainActivity loads (MainActivity.WEB_APP_URL). */
    private val bundledIndex = "https://appassets.androidplatform.net/assets/index.html"

    @Test
    fun theBundledPageIsTheApp() {
        assertEquals(Decision.ALLOW_APP, UrlPolicy.decide(bundledIndex))
        assertEquals(Decision.ALLOW_APP, UrlPolicy.decide("HTTPS://APPASSETS.ANDROIDPLATFORM.NET/assets/index.html"))
        assertEquals(Decision.ALLOW_APP, UrlPolicy.decide("https://appassets.androidplatform.net:443/assets/index.html"))
    }

    @Test
    fun anOutsideHttpsAddressOpensInTheBrowser() {
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://example.com"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://example.com/page?x=1"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("HTTPS://Example.com/"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("HTTPS://EXAMPLE.COM"))
    }

    @Test
    fun anyOtherHttpsAddressOnTheAppHostOpensInTheBrowser() {
        // The appassets host is not a real website: anything that is not the
        // bundled page is an outside address, so it goes to the browser.
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://appassets.androidplatform.net/"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://appassets.androidplatform.net/other/index.html"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://appassets.androidplatform.net/assets/css/styles.css"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://appassets.androidplatform.net/assets/../secret"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide("https://appassets.androidplatform.net:8443/assets/index.html"))
        assertEquals(Decision.OPEN_EXTERNAL, UrlPolicy.decide(bundledIndex + "?file=secret"))
    }

    @Test
    fun everythingElseIsBlocked() {
        assertEquals(Decision.BLOCK, UrlPolicy.decide("http://example.com"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("http://appassets.androidplatform.net/assets/index.html"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("mailto:"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("mailto:someone@example.com"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("mailto:a@b.c"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("javascript:"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("javascript:alert(1)"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("file:///sdcard/x"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("data:text/html,hello"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("data:text/html,x"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("about:blank"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("intent://scan/#Intent;scheme=zxing;end"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide("not a url"))
        assertEquals(Decision.BLOCK, UrlPolicy.decide(""))
        assertEquals(Decision.BLOCK, UrlPolicy.decide(null))
    }
}
