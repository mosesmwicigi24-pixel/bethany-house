package ke.co.bethanyhouse.hub.core

import android.content.SharedPreferences
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SessionBindingTest {
    private lateinit var server: MockWebServer
    private lateinit var scope: CoroutineScope
    private lateinit var session: SessionStore
    private lateinit var store: SecureStore
    private fun user(id: Int, role: String = "super_admin") = """{"id":$id,"email":"user$id@example.test","roles":[{"name":"$role"}],"permissions":[]}"""
    private fun loginBody(id: Int) = """{"token":"token$id","user":${user(id)}}"""
    private fun reply(code: Int, body: String, delay: Long = 0) = server.enqueue(MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body).setBodyDelay(delay, TimeUnit.MILLISECONDS))
    private fun take() = assertNotNull(server.takeRequest(3, TimeUnit.SECONDS))

    @BeforeTest fun setup() {
        server = MockWebServer().apply { start() }
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val client = ApiClient(server.url("/").toString().trimEnd('/').toHubBaseUrl(), DeviceIdentity("0123456789abcdef0123", "test", "1"))
        store = SecureStore.unencryptedForTests(BindingPrefs())
        session = SessionStore(client, store, scope)
    }
    @AfterTest fun teardown() { scope.cancel(); server.shutdown() }
    private suspend fun login(id: Int) { reply(200, loginBody(id)); session.signIn("user$id@example.test", "password", false); take() }
    private fun restartWithCachedUser(id: Int) {
        store.set("bh_admin_token", "token$id")
        store.set("bh_me_cache", user(id))
        val client = ApiClient(server.url("/").toString().trimEnd('/').toHubBaseUrl(), DeviceIdentity("0123456789abcdef0123", "test", "1"))
        session = SessionStore(client, store, scope)
    }

    @Test fun lateStartupResponseCannotOverwriteOrSignOutNewAccount() = runBlocking {
        restartWithCachedUser(1); reply(401, "{}", 400)
        val startup = async(Dispatchers.IO) { session.start() }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2); startup.await()
        assertEquals(2, session.current.me?.id)
        assertEquals("token2", session.bearerToken())
    }

    @Test fun startupCurrent401EndsSessionAndPinLockCanRetry() = runBlocking {
        restartWithCachedUser(1); reply(401, "{}")
        session.start(); take()
        assertEquals(SessionStore.State.SignedOut, session.current.state)
        restartWithCachedUser(1); reply(423, """{"reason":"pin_locked"}""")
        val startup = async(Dispatchers.IO) { session.start() }
        take(); withTimeout(3000) { session.snapshot.first { it.pinLocked } }
        reply(200, "{}"); reply(200, """{"user":${user(1)}}""")
        session.unlock("1234"); take(); startup.await(); take()
        assertEquals(1, session.current.me?.id)
        assertFalse(session.current.pinLocked)
    }

    @Test fun delayedFixIsDiscardedAfterAccountSwitch() = runBlocking {
        login(1)
        val binding = assertNotNull(session.captureBinding(1))
        val fixReady = CompletableDeferred<Unit>()
        val delayed = async(Dispatchers.IO) { fixReady.await(); session.putIfCurrent(binding, "/v1/admin/profile/sign-in-location/event", jsonOf("latitude" to 1.0, "longitude" to 2.0)) }
        login(2)
        fixReady.complete(Unit)
        assertFalse(delayed.await())
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))
        assertEquals(2, session.current.me?.id)
    }

    @Test fun lateAssociationResponseCannotRefreshOrReplaceLaterAccount() = runBlocking {
        login(1)
        val binding = assertNotNull(session.captureBinding(1))
        reply(200, "{}", 400)
        val write = async(Dispatchers.IO) { session.putIfCurrent(binding, "/v1/admin/profile/devices/5/association", jsonOf("decision" to "accept")) }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2)
        assertFalse(write.await())
        assertEquals(2, session.current.me?.id)
    }

    @Test fun lateRefresh401DoesNotSignOutAnotherAccount() = runBlocking {
        login(1)
        reply(401, "{}", 400)
        val refresh = async(Dispatchers.IO) { session.refreshMe() }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2)
        refresh.await()
        assertEquals(2, session.current.me?.id)
        assertEquals(SessionStore.State.SignedIn, session.current.state)
    }

    @Test fun currentRefresh401EndsTheCurrentSession() = runBlocking {
        login(1); reply(401, "{}")
        session.refreshMe(); take()
        assertEquals(SessionStore.State.SignedOut, session.current.state)
    }

    @Test fun currentRefreshForbiddenEndsOnlyThatSession() = runBlocking {
        login(1); reply(403, """{"message":"Staff access revoked"}""")
        session.refreshMe(); take()
        assertEquals(SessionStore.State.SignedOut, session.current.state)
    }

    @Test fun mismatchedServerIdentityClearsCachedSessionInsteadOfShowingTheWrongAccount() = runBlocking {
        login(1); reply(200, """{"user":${user(2)}}""")
        session.refreshMe(); take()
        assertEquals(SessionStore.State.SignedOut, session.current.state)
        assertNull(session.current.me)
    }

    @Test fun startupWithMismatchedCachedIdentityClearsSession() = runBlocking {
        restartWithCachedUser(1); reply(200, """{"user":${user(2)}}""")
        session.start(); take()
        assertEquals(SessionStore.State.SignedOut, session.current.state)
        assertNull(session.current.me)
    }

    @Test fun sameSessionPinLockCanUnlockAndRetryRefresh() = runBlocking {
        login(1); reply(423, """{"reason":"pin_locked"}""")
        val refresh = async(Dispatchers.IO) { session.refreshMe() }
        take()
        withTimeout(3000) { session.snapshot.first { it.pinLocked } }
        reply(200, "{}"); reply(200, """{"user":${user(1)}}""")
        session.unlock("1234"); take(); refresh.await(); take()
        assertFalse(session.current.pinLocked)
        assertEquals(1, session.current.me?.id)
    }

    @Test fun sameSessionStepUpCanConfirmAndRetryRefresh() = runBlocking {
        login(1); reply(403, """{"code":"step_up_required","method":"password"}""")
        val refresh = async(Dispatchers.IO) { session.refreshMe() }
        take(); withTimeout(3000) { session.snapshot.first { it.stepUp != null } }
        reply(200, "{}"); reply(200, """{"user":${user(1)}}""")
        session.stepUp("password", null); take(); refresh.await(); take()
        assertNull(session.current.stepUp)
        assertEquals(1, session.current.me?.id)
    }

    @Test fun accountSwitchCancelsOldPinWaiterWithoutLockingNewAccount() = runBlocking {
        login(1); reply(423, """{"reason":"pin_locked"}""")
        val refresh = async(Dispatchers.IO) { session.refreshMe() }
        take(); withTimeout(3000) { session.snapshot.first { it.pinLocked } }
        login(2); withTimeout(3000) { refresh.await() }
        assertFalse(session.current.pinLocked)
        assertEquals(2, session.current.me?.id)
    }

    @Test fun lateRenewalCannotReplaceAnotherAccountsToken() = runBlocking {
        login(1); reply(200, """{"token":"renewed1","expires_at":"2030-01-01T00:00:00Z"}""", 400)
        val renewal = async(Dispatchers.IO) { session.renewNow() }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2); renewal.await()
        assertEquals("token2", session.bearerToken())
        assertEquals(2, session.current.me?.id)
    }

    @Test fun currentRenewal401SignsOutAnd423RequiresPin() = runBlocking {
        login(1); reply(423, """{"reason":"pin_locked"}""")
        val renewal = async(Dispatchers.IO) { session.renewNow() }
        take(); withTimeout(3000) { session.snapshot.first { it.pinLocked } }
        reply(200, "{}"); reply(200, """{"token":"renewed1","expires_at":"2030-01-01T00:00:00Z"}""")
        session.unlock("1234"); take(); renewal.await(); take()
        assertEquals("renewed1", session.bearerToken())
        reply(401, "{}"); session.renewNow(); take()
        assertEquals(SessionStore.State.SignedOut, session.current.state)
    }

    @Test fun genericRequestLate401DoesNotExpireNewAccount() = runBlocking {
        login(1); reply(401, "{}", 400)
        val old = async(Dispatchers.IO) { runCatching { session.client.get("/v1/admin/orders") } }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2); assertTrue(old.await().isFailure)
        assertEquals(2, session.current.me?.id)
        assertEquals("token2", session.bearerToken())
    }

    @Test fun genericRequestCurrent401ExpiresCurrentAccount() = runBlocking {
        login(1); reply(401, "{}")
        assertTrue(runCatching { session.client.get("/v1/admin/orders") }.isFailure)
        take(); assertEquals(SessionStore.State.SignedOut, session.current.state)
    }

    @Test fun genericRequestCurrentPinChallengeRetriesWithOriginalSession() = runBlocking {
        login(1); reply(423, """{"reason":"pin_locked"}""")
        val request = async(Dispatchers.IO) { session.client.get("/v1/admin/orders") }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        withTimeout(3000) { session.snapshot.first { it.pinLocked } }
        reply(200, "{}"); reply(200, "{}")
        session.unlock("1234"); take(); request.await()
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        assertEquals(1, session.current.me?.id)
    }

    @Test fun genericRequestOldPinChallengeDoesNotLockNewAccount() = runBlocking {
        login(1); reply(423, """{"reason":"pin_locked"}""", 400)
        val old = async(Dispatchers.IO) { runCatching { session.client.get("/v1/admin/orders") } }
        take(); login(2); assertTrue(old.await().isFailure)
        assertFalse(session.current.pinLocked)
        assertEquals(2, session.current.me?.id)
    }

    @Test fun pinnedAndAnonymousRequestsIgnoreCallerAuthorizationInAnyCase() = runBlocking {
        val client = ApiClient(server.url("/").toString().trimEnd('/').toHubBaseUrl(), DeviceIdentity("0123456789abcdef0123", "test", "1"))
        val request = ApiClient.Request(ApiClient.Method.GET, "/test", headers = mapOf("authorization" to "Bearer attacker"))
        reply(200, "{}"); client.sendPinned(request, "token1")
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        reply(200, "{}"); client.sendAnonymous(request)
        assertNull(take().getHeader("Authorization"))
    }

    @Test fun lateLoginSuccessCannotReplaceNewAccountAndUsesNoBearer() = runBlocking {
        login(1)
        reply(200, loginBody(1), 400)
        val oldLogin = async(Dispatchers.IO) { session.signIn("user1@example.test", "password", false) }
        assertNull(take().getHeader("Authorization"))
        login(2); oldLogin.await()
        assertEquals(2, session.current.me?.id)
        assertEquals("token2", session.bearerToken())
    }

    @Test fun lateLogin401CannotSignOutNewAccount() = runBlocking {
        login(1); reply(401, "{}", 400)
        val oldLogin = async(Dispatchers.IO) { session.signIn("user1@example.test", "bad", false) }
        assertNull(take().getHeader("Authorization"))
        login(2); oldLogin.await()
        assertEquals(2, session.current.me?.id)
        assertEquals("token2", session.bearerToken())
    }

    @Test fun delayedSignOutCannotClearNewAccount() = runBlocking {
        login(1); reply(200, "{}", 400)
        val oldLogout = async(Dispatchers.IO) { session.signOut() }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2); oldLogout.await()
        assertEquals(2, session.current.me?.id)
        assertEquals("token2", session.bearerToken())
    }

    @Test fun delayedPinUnlockCannotChangeNewAccount() = runBlocking {
        login(1); reply(423, """{"reason":"pin_locked"}""")
        val refresh = async(Dispatchers.IO) { session.refreshMe() }
        take(); withTimeout(3000) { session.snapshot.first { it.pinLocked } }
        reply(401, "{}", 400)
        val oldUnlock = async(Dispatchers.IO) { session.unlock("1234") }
        assertEquals("Bearer token1", take().getHeader("Authorization"))
        login(2); oldUnlock.await(); refresh.await()
        assertEquals(2, session.current.me?.id)
        assertFalse(session.current.pinLocked)
    }

    @Test fun demotionRevokesBoundLocationAccessAndDropsLateResponse() = runBlocking {
        login(1)
        val old = assertNotNull(session.captureBinding(1, requireSuperAdmin = true))
        reply(200, """{"data":{"latitude":1.0,"longitude":2.0}}""", 400)
        val details = async(Dispatchers.IO) { session.getIfCurrent(old, "/v1/admin/security/sign-in-locations/event", true) }
        take()
        reply(200, """{"user":${user(1, "staff")}}""")
        session.refreshMe(); take()
        assertNull(details.await())
        assertFalse(session.isCurrentBinding(old, requireSuperAdmin = true))
        assertNull(session.captureBinding(1, requireSuperAdmin = true))
        assertNull(session.getIfCurrent(old, "/v1/admin/security/sign-in-locations/event", true))
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))
    }
}

private class BindingPrefs : SharedPreferences {
    private val map = mutableMapOf<String, Any?>()
    override fun getAll(): MutableMap<String, *> = map
    override fun getString(key: String?, defValue: String?): String? = map[key] as String? ?: defValue
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
    override fun getInt(key: String?, defValue: Int): Int = defValue
    override fun getLong(key: String?, defValue: Long): Long = defValue
    override fun getFloat(key: String?, defValue: Float): Float = defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = defValue
    override fun contains(key: String?): Boolean = map.containsKey(key)
    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        override fun putString(key: String?, value: String?) = apply { map[key!!] = value }
        override fun putStringSet(key: String?, values: MutableSet<String>?) = this
        override fun putInt(key: String?, value: Int) = this
        override fun putLong(key: String?, value: Long) = this
        override fun putFloat(key: String?, value: Float) = this
        override fun putBoolean(key: String?, value: Boolean) = this
        override fun remove(key: String?) = apply { map.remove(key) }
        override fun clear() = apply { map.clear() }
        override fun commit() = true
        override fun apply() {}
    }
}
