package ke.co.bethanyhouse.hub.ui.auth

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.app.ActivityCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.util.UUID
import ke.co.bethanyhouse.hub.LocalEnv
import ke.co.bethanyhouse.hub.core.get
import ke.co.bethanyhouse.hub.core.int
import ke.co.bethanyhouse.hub.core.jsonOf
import ke.co.bethanyhouse.hub.core.SessionStore
import ke.co.bethanyhouse.hub.core.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Post-authentication prompts. Installation IDs are signals, never authentication factors. */
@Composable
internal fun SignInDevicePrompts() {
    val env = LocalEnv.current
    val snapshot by env.session.snapshot.collectAsStateWithLifecycle()
    val me = snapshot.me ?: return
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val prefs = remember(context) { context.getSharedPreferences("sign_in_security", Context.MODE_PRIVATE) }
    val permissionAskedKey = "sign_in_location_permission_asked"
    var suppressedEvent by remember(me.id) { mutableStateOf<String?>(null) }
    var suppressedDevice by remember(me.id) { mutableStateOf<Int?>(null) }
    var name by remember(me.id) { mutableStateOf("") }
    var busy by remember(me.id) { mutableStateOf(false) }
    var error by remember(me.id) { mutableStateOf<String?>(null) }
    var pendingPermission by remember { mutableStateOf<Pair<String, SessionStore.SessionBinding>?>(null) }
    val event = me.raw["_location_capture"]["event_id"].str?.takeIf { runCatching { UUID.fromString(it) }.isSuccess && it != suppressedEvent }
    val device = me.currentDevice
    val deviceId = device["id"].int?.takeIf { device["association_status"].str == "pending" && it != suppressedDevice }
    val suggestion = "${me.firstName}'s ${device["kind_label"].str ?: "device"}"

    fun submitLocation(binding: SessionStore.SessionBinding, id: String, status: String, lat: Double? = null, lon: Double? = null, accuracy: Double? = null, at: String? = null) {
        scope.launch {
            if (!env.session.isCurrentBinding(binding) || env.session.current.me?.raw["_location_capture"]["event_id"].str != id) return@launch
            busy = true; error = null
            try {
                val body = if (status == "granted") jsonOf("status" to status, "latitude" to lat, "longitude" to lon, "accuracy_m" to accuracy, "captured_at" to at) else jsonOf("status" to status)
                if (env.session.putIfCurrent(binding, "/v1/admin/profile/sign-in-location/$id", body)) {
                    suppressedEvent = id
                    env.session.refreshMe()
                }
            } catch (e: CancellationException) { throw e }
              catch (_: Exception) { if (env.session.isCurrentBinding(binding)) { suppressedEvent = id; error = "Could not record the location. You can continue." } }
            if (env.session.isCurrentBinding(binding)) busy = false
        }
    }
    fun locate(binding: SessionStore.SessionBinding, id: String) {
        scope.launch {
            if (!env.session.isCurrentBinding(binding)) return@launch
            busy = true; error = null
            val fix = try { env.location.currentFix(12_000) } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
            if (!env.session.isCurrentBinding(binding) || env.session.current.me?.raw["_location_capture"]["event_id"].str != id) return@launch
            busy = false
            if (fix != null && fix.accuracyMeters != null) submitLocation(binding, id, "granted", fix.latitude, fix.longitude, fix.accuracyMeters, fix.at.toString())
            else submitLocation(binding, id, "unavailable")
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val pending = pendingPermission ?: return@rememberLauncherForActivityResult
        pendingPermission = null
        val (id, binding) = pending
        if (!env.session.isCurrentBinding(binding) || env.session.current.me?.raw["_location_capture"]["event_id"].str != id) return@rememberLauncherForActivityResult
        if (result.values.any { it }) locate(binding, id) else submitLocation(binding, id, "denied")
    }
    fun share(binding: SessionStore.SessionBinding, id: String) {
        if (!env.session.isCurrentBinding(binding)) return
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val previouslyDenied = (context as? Activity)?.let {
            ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.ACCESS_FINE_LOCATION) ||
                ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.ACCESS_COARSE_LOCATION)
        } ?: false
        if (granted) locate(binding, id)
        else if (previouslyDenied || prefs.getBoolean(permissionAskedKey, false)) submitLocation(binding, id, "denied")
        else {
            prefs.edit().putBoolean(permissionAskedKey, true).apply()
            pendingPermission = id to binding
            permission.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
        }
    }
    fun associate(id: Int, accept: Boolean) {
        val binding = env.session.captureBinding(expectedAccountId = me.id) ?: return
        val chosen = name.trim().ifEmpty { suggestion }.take(60)
        scope.launch {
            if (!env.session.isCurrentBinding(binding)) return@launch
            busy = true; error = null
            try {
                val body = if (accept) jsonOf("decision" to "accept", "name" to chosen) else jsonOf("decision" to "decline")
                if (env.session.putIfCurrent(binding, "/v1/admin/profile/devices/$id/association", body)) {
                    suppressedDevice = id
                    env.session.refreshMe()
                }
            } catch (e: CancellationException) { throw e }
              catch (_: Exception) { if (env.session.isCurrentBinding(binding)) error = "Could not save this choice. Please try again." }
            if (env.session.isCurrentBinding(binding)) busy = false
        }
    }

    LaunchedEffect(event) {
        val binding = env.session.captureBinding(expectedAccountId = me.id)
        if (event != null && binding != null) share(binding, event)
    }

    if (event == null && deviceId != null) {
        AlertDialog(
            onDismissRequest = { if (!busy) { suppressedDevice = deviceId; error = null } },
            title = { Text("Associate this device?") },
            text = { Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("You signed in using ${device["facts"].str ?: "this device"}. Associate this app installation with your account?")
                OutlinedTextField(value = name, onValueChange = { name = it.take(60) }, label = { Text("Device name") }, placeholder = { Text(suggestion) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                Text("The name is for your account. Reinstalling the app may make it appear new. This does not change your sign-in security.")
                error?.let { Text(it) }
            } },
            confirmButton = { Button(enabled = !busy && (name.trim().isEmpty() || name.trim().length >= 2), onClick = { associate(deviceId, true) }) { Text("Associate") } },
            dismissButton = { TextButton(enabled = !busy, onClick = { associate(deviceId, false) }) { Text("Don’t associate") } },
        )
    }
}
