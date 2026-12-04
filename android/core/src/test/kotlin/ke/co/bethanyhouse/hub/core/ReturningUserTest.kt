package ke.co.bethanyhouse.hub.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * Who the sign-in screen greets (owner, 2026-11-30): kept when a session ends
 * on its own, forgotten when the person signs out or says "Not you?".
 */
class ReturningUserTest {
    private lateinit var server: MockWebServer
    private lateinit var prefs: MemoryPrefs
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

    @BeforeTest fun setUp() { server = MockWebServer().apply { start() }; prefs = MemoryPrefs() }
    @AfterTest fun tearDown() { scope.cancel(); server.shutdown() }

    private fun session() = SessionStore(
        ApiClient(server.url("/").toString().trimEnd('/').toHubBaseUrl(), DeviceIdentity("0123456789abcdef0123", "Android", "1")),
        SecureStore.unencryptedForTests(prefs), scope,
    )

    private fun reply(code: Int, body: String) = server.enqueue(MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body))

    private val signedIn = """{"token":"7|made-up-token","user":{"id":7,"first_name":"Wanjiru","last_name":"Kamau","email":"wanjiru@example.test","permissions":[],"roles":[]}}"""

    @Test fun aSessionThatEndsOnItsOwnKeepsTheNameForTheSignInScreen() = runBlocking {
        val s = session()
        assertNull(s.current.returning, "nobody has signed in on this device yet")

        reply(200, signedIn)
        s.signIn("wanjiru@example.test", "a-password", remember = true)
        assertEquals(ReturningUser("Wanjiru", "wanjiru@example.test"), s.current.returning)

        // The server ends it (idle or shift limit): the API client reports 401.
        s.sessionExpired()
        assertEquals(SessionStore.State.SignedOut, s.current.state)
        assertNull(s.current.me)
        assertEquals(ReturningUser("Wanjiru", "wanjiru@example.test"), s.current.returning)

        // And it is still there when the app is opened again later.
        val reopened = session()
        reopened.start()
        assertEquals(SessionStore.State.SignedOut, reopened.current.state)
        assertEquals("Wanjiru", reopened.current.returning?.name)
    }

    @Test fun signingOutByHandForgetsIt() = runBlocking {
        val s = session()
        reply(200, signedIn)
        s.signIn("wanjiru@example.test", "a-password", remember = true)
        reply(200, """{"message":"Signed out"}""")
        s.signOut()
        assertNull(s.current.returning)
        assertNull(session().current.returning, "nothing is left on the device")
    }

    @Test fun notYouForgetsItWithoutTouchingAnythingElse() = runBlocking {
        val s = session()
        reply(200, signedIn)
        s.signIn("wanjiru@example.test", "a-password", remember = true)
        s.sessionExpired()
        s.forgetReturningUser()
        assertNull(s.current.returning)
        assertEquals(SessionStore.State.SignedOut, s.current.state)
        assertNull(session().current.returning)
    }

    @Test fun onlyANameAndAnEmailAreKept() {
        val kept = ReturningUser("Wanjiru", "wanjiru@example.test").encode()
        assertEquals("Wanjiru\nwanjiru@example.test", kept)
        assertEquals(ReturningUser("Wanjiru", "wanjiru@example.test"), ReturningUser.decode(kept))
        assertNull(ReturningUser.decode(null))
        assertNull(ReturningUser.decode("no email here"))
        assertNull(ReturningUser.decode("Wanjiru\nnot-an-email"))
    }
}
