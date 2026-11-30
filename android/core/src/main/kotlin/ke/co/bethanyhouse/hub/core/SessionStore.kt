package ke.co.bethanyhouse.hub.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import java.time.Duration
import java.time.Instant

/**
 * The signed-in session, shared by every screen (react-admin's auth.store.ts
 * and security.store.ts in one place).
 *
 * Owns the bearer token (secure store), the person and their effective
 * permissions, the session policy and its idle clock, token renewal, and the
 * PIN-lock and step-up dialogs the API client waits on. Everything the app
 * shows is derived from `me`; nothing here computes business data.
 */
class SessionStore(
    val client: ApiClient,
    private val store: SecureStore,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
    /** Which app this is; decides home and what may be shown ([AppFlavor]). */
    val flavor: AppFlavor = AppFlavor.HUB,
) : SessionAuth {

    /** Opaque initiating session. Never include its token in logs or user-facing state. */
    class SessionBinding internal constructor(internal val token: String, internal val accountId: Int?, internal val revision: Long, internal val startup: Boolean = false) {
        override fun toString(): String = "SessionBinding([redacted])"
    }

    sealed class State {
        data object Starting : State()
        data object SignedOut : State()
        data object SigningIn : State()
        data class TwoFactor(val userId: Int, val challenge: String) : State()
        data class TwoFactorSetup(val userId: Int, val setupToken: String) : State()
        data object SignedIn : State()
    }

    data class Snapshot(
        val state: State = State.Starting,
        val me: Me? = null,
        val permissions: PermissionSet = PermissionSet.NONE,
        val tokenExpiresAt: Instant? = null,
        val sessionStartedAt: Instant? = null,
        val startupError: ApiError? = null,
        val pinLocked: Boolean = false,
        val stepUp: StepUpChallenge? = null,
        val heldDownload: JsonElement? = null,
        val idleLockedOut: Boolean = false,
        val flavor: AppFlavor = AppFlavor.HUB,
    ) {
        val home: Route get() = flavor.home(permissions)
        /** Signed in to an app this person may use (Tailors Hub needs production access). */
        val mayUseApp: Boolean get() = flavor.mayUse(permissions)
        fun can(permission: String) = permissions.can(permission)
        fun allows(gate: NavGate) = gate.allows(permissions)
    }

    private val _snapshot = MutableStateFlow(Snapshot(flavor = flavor))
    val snapshot: StateFlow<Snapshot> = _snapshot.asStateFlow()
    val current: Snapshot get() = _snapshot.value

    val auth = AuthService(client)
    var pushRegistrar: PushRegistration? = null

    @Volatile private var token: String? = store.get(TOKEN)
    private val identityLock = Any()
    private var identityRevision: Long = 0
    private var signInRevision: Long = 0
    private val pinWaiters = mutableListOf<CompletableDeferred<Boolean>>()
    private val stepUpWaiters = mutableListOf<CompletableDeferred<Boolean>>()
    private val waitersLock = Mutex()
    @Volatile private var lastActivity: Instant = Instant.now()
    private var renewalJob: Job? = null
    private var idleJob: Job? = null

    init { client.auth = this }

    // ── Start ────────────────────────────────────────────────────────────────

    /**
     * Restores the session: a cached `me` renders at once (offline too), then
     * `/me` confirms it. Only 401/403 from `/me` clear the session; an
     * unreachable API keeps the cached session and reports the startup problem.
     */
    suspend fun start() {
        val startupToken = synchronized(identityLock) { token }
        if (startupToken == null) {
            synchronized(identityLock) { if (token == null && current.state == State.Starting) _snapshot.update { it.copy(state = State.SignedOut) } }
            return
        }
        val cached = store.get(ME_CACHE)?.let(Me::decode)
        val binding = synchronized(identityLock) {
            if (token != startupToken || current.state != State.Starting) return
            cached?.let { apply(it); _snapshot.update { s -> s.copy(state = State.SignedIn) } }
            SessionBinding(startupToken, current.me?.id, identityRevision, startup = true)
        }
        try {
            val fresh = withBinding(binding) { auth.mePinned(binding.token, false) } ?: return
            if (binding.accountId != null && fresh.id != binding.accountId) { clearSession(binding); return }
            synchronized(identityLock) {
                if (!isCurrentLocked(binding)) return
                apply(fresh)
                _snapshot.update { it.copy(state = State.SignedIn, startupError = null) }
            }
            scheduleRenewal()
            startIdleClock()
            pushRegistrar?.register(this)
        } catch (e: ApiError) {
            if (!isCurrentBinding(binding)) return
            if ((e.status == 401 || e.status == 403) && e.reason != "step_up_required" && e.reason != "download_approval_required") clearSession(binding)
            else synchronized(identityLock) { if (isCurrentLocked(binding)) _snapshot.update { it.copy(startupError = e, state = if (it.me == null) State.SignedOut else it.state) } }
        }
    }

    // ── Sign-in ──────────────────────────────────────────────────────────────

    suspend fun signIn(email: String, password: String, remember: Boolean) {
        val attempt = synchronized(identityLock) { signInRevision++; _snapshot.update { it.copy(state = State.SigningIn) }; signInRevision }
        try {
            handle(auth.login(email, password, remember), attempt)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val currentAttempt = synchronized(identityLock) {
                if (attempt != signInRevision) false else { _snapshot.update { it.copy(state = State.SignedOut) }; true }
            }
            if (!currentAttempt) return
            throw e
        }
    }

    suspend fun verifyTwoFactor(code: String?, recoveryCode: String?) {
        val (s, attempt) = synchronized(identityLock) { (current.state as? State.TwoFactor ?: return) to signInRevision }
        handle(auth.verifyTwoFactor(s.userId, s.challenge, code, recoveryCode), attempt)
    }

    suspend fun beginTwoFactorSetup(): AuthService.TwoFactorSetup {
        val (s, attempt) = synchronized(identityLock) { (current.state as? State.TwoFactorSetup ?: throw ApiError(0, "No setup in progress")) to signInRevision }
        val result = auth.beginTwoFactorSetup(s.userId, s.setupToken)
        if (synchronized(identityLock) { signInRevision != attempt }) throw ApiError(0, "Sign-in was cancelled.")
        return result
    }

    suspend fun confirmTwoFactorSetup(code: String): List<String> {
        val (s, attempt) = synchronized(identityLock) { (current.state as? State.TwoFactorSetup ?: throw ApiError(0, "No setup in progress")) to signInRevision }
        val r = auth.confirmTwoFactorSetup(s.userId, s.setupToken, code)
        return if (handle(r.outcome, attempt)) r.recoveryCodes else emptyList()
    }

    private suspend fun handle(outcome: AuthService.LoginOutcome, attempt: Long): Boolean {
        when (outcome) {
            is AuthService.LoginOutcome.TwoFactorRequired -> return synchronized(identityLock) {
                if (attempt != signInRevision) false else { _snapshot.update { it.copy(state = State.TwoFactor(outcome.userId, outcome.challenge)) }; true }
            }
            is AuthService.LoginOutcome.TwoFactorSetupRequired -> return synchronized(identityLock) {
                if (attempt != signInRevision) false else { _snapshot.update { it.copy(state = State.TwoFactorSetup(outcome.userId, outcome.setupToken)) }; true }
            }
            is AuthService.LoginOutcome.Session -> {
                val installed = waitersLock.withLock {
                    synchronized(identityLock) {
                        if (attempt != signInRevision) return@synchronized false
                        if (token != outcome.token) {
                            pinWaiters.forEach { it.complete(false) }; pinWaiters.clear()
                            stepUpWaiters.forEach { it.complete(false) }; stepUpWaiters.clear()
                        }
                        token = outcome.token
                        identityRevision++
                        store.set(TOKEN, outcome.token)
                        apply(outcome.me)
                        _snapshot.update { it.copy(state = State.SignedIn, startupError = null, tokenExpiresAt = null, sessionStartedAt = Instant.now(), pinLocked = false, stepUp = null, heldDownload = null) }
                        true
                    }
                }
                if (!installed) return false
                scheduleRenewal()
                startIdleClock()
                pushRegistrar?.register(this)
                return true
            }
        }
    }

    fun cancelSignIn() { synchronized(identityLock) { signInRevision++; _snapshot.update { it.copy(state = State.SignedOut) } } }

    // ── Session ──────────────────────────────────────────────────────────────

    suspend fun signOut() {
        val binding = captureSecurityBinding() ?: return
        pushRegistrar?.unregister(this, binding)
        try { withBinding(binding) { auth.logoutPinned(binding.token) } } catch (_: ApiError) { /* clear locally if still current */ }
        clearSession(binding)
    }

    private suspend fun clearSession(expected: SessionBinding? = null) {
        waitersLock.withLock {
            val cleared = synchronized(identityLock) {
                if (expected != null && !isCurrentLocked(expected)) false else {
                    renewalJob?.cancel(); idleJob?.cancel()
                    token = null
                    identityRevision++
                    signInRevision++
                    store.remove(TOKEN); store.remove(ME_CACHE)
                    _snapshot.value = Snapshot(state = State.SignedOut, flavor = flavor)
                    true
                }
            }
            if (!cleared) return
            pinWaiters.forEach { it.complete(false) }; pinWaiters.clear()
            stepUpWaiters.forEach { it.complete(false) }; stepUpWaiters.clear()
        }
    }

    suspend fun refreshMe(background: Boolean = true) {
        val binding = captureBinding() ?: return
        val fresh = try { withBinding(binding) { auth.mePinned(binding.token, background) } } catch (e: ApiError) {
            if (e.status == 403 && e.reason != "step_up_required" && e.reason != "download_approval_required") clearSession(binding)
            null
        } ?: return
        if (fresh.id != binding.accountId) { clearSession(binding); return }
        synchronized(identityLock) {
            if (isCurrentLocked(binding)) apply(fresh)
        }
    }

    private fun apply(me: Me) {
        synchronized(identityLock) {
            val old = current.me
            if (old == null || old.id != me.id || old.roles != me.roles || old.permissions != me.permissions) identityRevision++
            store.set(ME_CACHE, me.encode())
            _snapshot.update { it.copy(me = me, permissions = PermissionSet.of(me)) }
        }
    }

    fun captureBinding(expectedAccountId: Int? = null, requireSuperAdmin: Boolean = false): SessionBinding? = synchronized(identityLock) {
        val me = current.me ?: return@synchronized null
        val token = token ?: return@synchronized null
        if (current.state != State.SignedIn || (expectedAccountId != null && expectedAccountId != me.id) || (requireSuperAdmin && !me.isSuperAdmin)) return@synchronized null
        SessionBinding(token, me.id, identityRevision)
    }

    private fun captureSecurityBinding(): SessionBinding? = synchronized(identityLock) {
        val token = token ?: return@synchronized null
        if (current.state != State.SignedIn && current.state != State.Starting) return@synchronized null
        SessionBinding(token, current.me?.id, identityRevision, startup = current.state == State.Starting)
    }

    private fun isCurrentLocked(binding: SessionBinding, requireSuperAdmin: Boolean = false): Boolean =
        (current.state == State.SignedIn || (binding.startup && current.state == State.Starting)) && current.me?.id == binding.accountId && token == binding.token && identityRevision == binding.revision &&
            (!requireSuperAdmin || current.me?.isSuperAdmin == true)

    fun isCurrentBinding(binding: SessionBinding, requireSuperAdmin: Boolean = false): Boolean = synchronized(identityLock) {
        isCurrentLocked(binding, requireSuperAdmin)
    }

    suspend fun putIfCurrent(binding: SessionBinding, path: String, body: JsonElement): Boolean {
        return withBinding(binding) { client.sendPinned(ApiClient.Request(ApiClient.Method.PUT, path, body = ApiClient.Body.Json(body)), binding.token) } != null
    }

    suspend fun postIfCurrent(binding: SessionBinding, path: String, body: JsonElement): Boolean {
        return withBinding(binding) { client.sendPinned(ApiClient.Request(ApiClient.Method.POST, path, body = ApiClient.Body.Json(body)), binding.token) } != null
    }

    suspend fun getIfCurrent(binding: SessionBinding, path: String, requireSuperAdmin: Boolean = false): ApiClient.Response? {
        return withBinding(binding, requireSuperAdmin) { client.sendPinned(ApiClient.Request(ApiClient.Method.GET, path, background = true), binding.token) }
    }

    internal suspend fun sendBoundRequest(request: ApiClient.Request): ApiClient.Response {
        val binding = captureSecurityBinding() ?: return client.sendAnonymous(request)
        return withBinding(binding, throwOnUnauthorized = true) { client.sendPinned(request, binding.token) }
            ?: throw ApiError(0, "The session changed while the request was in progress.", reason = "session_changed")
    }

    /** Retries and security prompts are attached only to the initiating session. */
    private suspend fun <T> withBinding(binding: SessionBinding, requireSuperAdmin: Boolean = false, throwOnUnauthorized: Boolean = false, action: suspend () -> T): T? {
        var pinRetries = 3
        var stepUpRetries = 2
        while (isCurrentBinding(binding, requireSuperAdmin)) {
            try {
                val result = action()
                return result.takeIf { isCurrentBinding(binding, requireSuperAdmin) }
            } catch (e: ApiError) {
                if (!isCurrentBinding(binding, requireSuperAdmin)) return null
                when {
                    e.status == 401 -> { clearSession(binding); if (throwOnUnauthorized) throw e; return null }
                    e.status == 423 && e.reason == "pin_locked" && pinRetries-- > 0 -> if (!awaitPinUnlockBound(binding)) return null
                    e.status == 403 && e.reason == "step_up_required" && stepUpRetries-- > 0 -> if (!awaitStepUpBound(binding, StepUpChallenge.from(e.raw))) return null
                    e.status == 403 && e.reason == "download_approval_required" -> {
                        synchronized(identityLock) { if (isCurrentLocked(binding)) _snapshot.update { it.copy(heldDownload = e.raw) } }
                        throw e
                    }
                    else -> throw e
                }
            }
        }
        return null
    }

    private suspend fun awaitPinUnlockBound(binding: SessionBinding): Boolean {
        val result = CompletableDeferred<Boolean>()
        val added = waitersLock.withLock {
            synchronized(identityLock) {
                if (!isCurrentLocked(binding)) false else {
                    pinWaiters += result
                    _snapshot.update { it.copy(pinLocked = true) }
                    true
                }
            }
        }
        return added && result.await() && isCurrentBinding(binding)
    }

    private suspend fun awaitStepUpBound(binding: SessionBinding, challenge: StepUpChallenge): Boolean {
        val result = CompletableDeferred<Boolean>()
        val added = waitersLock.withLock {
            synchronized(identityLock) {
                if (!isCurrentLocked(binding)) false else {
                    stepUpWaiters += result
                    _snapshot.update { it.copy(stepUp = challenge) }
                    true
                }
            }
        }
        return added && result.await() && isCurrentBinding(binding)
    }

    // ── Activity, idle, renewal ──────────────────────────────────────────────

    /** Called by the app on every user interaction. */
    fun touch() { lastActivity = Instant.now() }

    /** Mirrors SessionPolicy on the client so the lock appears when the server would apply it. */
    private fun startIdleClock() {
        idleJob?.cancel()
        val policy = current.me?.sessionPolicy ?: return
        idleJob = scope.launch {
            while (isActive) {
                delay(15_000)
                val idleMinutes = Duration.between(lastActivity, Instant.now()).toMillis() / 60_000.0
                if (idleMinutes > policy.idleMinutes) {
                    if (policy.onIdle == SessionPolicy.OnIdle.PIN_LOCK) _snapshot.update { it.copy(pinLocked = true) }
                    else _snapshot.update { it.copy(idleLockedOut = true) }
                }
            }
        }
    }

    /**
     * Renew before expiry: at 75% of the remaining life, and on foreground
     * when less than a day remains. The server caps the new expiry at the
     * role's absolute limit, so this never extends a session the policy would end.
     */
    private fun scheduleRenewal() {
        renewalJob?.cancel()
        renewalJob = scope.launch {
            delay(5_000)
            while (isActive) {
                renewNow()
                delay(renewalDelaySeconds(current.tokenExpiresAt, Instant.now()) * 1000)
            }
        }
    }

    suspend fun renewNow() {
        if (current.state != State.SignedIn || current.pinLocked) return
        val binding = captureBinding() ?: return
        try {
            val r = withBinding(binding) { auth.renewPinned(binding.token) } ?: return
            synchronized(identityLock) {
                if (isCurrentLocked(binding)) {
                    token = r.token
                    identityRevision++
                    store.set(TOKEN, r.token)
                    _snapshot.update { it.copy(tokenExpiresAt = r.expiresAt, sessionStartedAt = r.sessionStartedAt ?: it.sessionStartedAt) }
                }
            }
        } catch (e: ApiError) {
            if (e.status == 409 && isCurrentBinding(binding)) renewalJob?.cancel()  // not renewable: keep using it until it ends
        }
    }

    /** Foreground hook: confirm the session and renew when it is close. */
    suspend fun didBecomeActive() {
        touch()
        _snapshot.update { it.copy(idleLockedOut = false) }
        if (current.state != State.SignedIn) return
        refreshMe(background = true)
        val exp = current.tokenExpiresAt
        if (exp != null && Duration.between(Instant.now(), exp).toHours() < 24) renewNow()
    }

    // ── PIN lock & step-up (SessionAuth) ─────────────────────────────────────

    override suspend fun bearerToken(): String? = token
    override suspend fun sessionExpired() { clearSession() }

    override suspend fun awaitPinUnlock(): Boolean {
        val d = CompletableDeferred<Boolean>()
        waitersLock.withLock { pinWaiters += d }
        _snapshot.update { it.copy(pinLocked = true) }
        return d.await()
    }

    override suspend fun awaitStepUp(challenge: StepUpChallenge): Boolean {
        val d = CompletableDeferred<Boolean>()
        waitersLock.withLock { stepUpWaiters += d }
        _snapshot.update { it.copy(stepUp = challenge) }
        return d.await()
    }

    override suspend fun downloadHeld(payload: JsonElement?) { _snapshot.update { it.copy(heldDownload = payload) } }
    fun clearHeldDownload() { _snapshot.update { it.copy(heldDownload = null) } }

    /** Terminal PIN entered on the lock overlay. */
    suspend fun unlock(pin: String) {
        val binding = captureSecurityBinding() ?: return
        try { auth.unlockPinned(binding.token, pin) } catch (e: ApiError) {
            if (!isCurrentBinding(binding)) return
            if (e.status == 401) clearSession(binding)
            throw e
        }
        waitersLock.withLock {
            synchronized(identityLock) {
                if (isCurrentLocked(binding)) {
                    _snapshot.update { it.copy(pinLocked = false) }
                    touch()
                    pinWaiters.forEach { it.complete(true) }; pinWaiters.clear()
                }
            }
        }
    }

    suspend fun abandonLock() { signOut() }

    suspend fun stepUp(password: String?, code: String?) {
        val binding = captureSecurityBinding() ?: return
        try { auth.stepUpPinned(binding.token, password, code) } catch (e: ApiError) {
            if (!isCurrentBinding(binding)) return
            if (e.status == 401) clearSession(binding)
            throw e
        }
        waitersLock.withLock {
            synchronized(identityLock) {
                if (isCurrentLocked(binding)) {
                    _snapshot.update { it.copy(stepUp = null) }
                    stepUpWaiters.forEach { it.complete(true) }; stepUpWaiters.clear()
                }
            }
        }
    }

    suspend fun stepUpSucceeded() {
        _snapshot.update { it.copy(stepUp = null) }
        waitersLock.withLock { stepUpWaiters.forEach { it.complete(true) }; stepUpWaiters.clear() }
    }

    suspend fun cancelStepUp() {
        _snapshot.update { it.copy(stepUp = null) }
        waitersLock.withLock { stepUpWaiters.forEach { it.complete(false) }; stepUpWaiters.clear() }
    }

    companion object {
        private const val TOKEN = "bh_admin_token"
        private const val ME_CACHE = "bh_me_cache"

        /** Seconds until the next renewal attempt. */
        fun renewalDelaySeconds(expiresAt: Instant?, now: Instant): Long {
            expiresAt ?: return 6 * 3600
            val remaining = Duration.between(now, expiresAt).seconds
            if (remaining <= 0) return 60
            return maxOf(60L, minOf((remaining * 0.75).toLong(), 12 * 3600L))
        }
    }
}
