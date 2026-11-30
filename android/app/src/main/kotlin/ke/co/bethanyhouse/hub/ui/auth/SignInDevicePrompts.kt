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
import ke.co.bethanyhouse.hub.core.str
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
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val event = me.raw["_location_capture"]["event_id"].str?.takeIf { runCatching { UUID.fromString(it) }.isSuccess && it != suppressedEvent }
    val device = me.currentDevice
    val deviceId = device["id"].int?.takeIf { device["association_status"].str == "pending" && it != suppressedDevice }
    val suggestion = "${me.firstName}'s ${device["kind_label"].str ?: "device"}"

    fun submitLocation(id: String, status: String, lat: Double? = null, lon: Double? = null, accuracy: Double? = null, at: String? = null) {
        scope.launch {
            busy = true; error = null
            try {
                val body = if (status == "granted") jsonOf("status" to status, "latitude" to lat, "longitude" to lon, "accuracy_m" to accuracy, "captured_at" to at) else jsonOf("status" to status)
                env.session.client.put("/v1/admin/profile/sign-in-location/$id", body)
                suppressedEvent = id
                env.session.refreshMe()
            } catch (_: Exception) { suppressedEvent = id; error = "Could not record the location. You can continue." }
            busy = false
        }
    }
    fun locate(id: String) {
        scope.launch {
            busy = true; error = null
            val fix = try { env.location.currentFix(12_000) } catch (_: Exception) { null }
            busy = false
            if (fix != null && fix.accuracyMeters != null) submitLocation(id, "granted", fix.latitude, fix.longitude, fix.accuracyMeters, fix.at.toString())
            else submitLocation(id, "unavailable")
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val id = event ?: return@rememberLauncherForActivityResult
        if (result.values.any { it }) locate(id) else submitLocation(id, "denied")
    }
    fun share(id: String) {
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val previouslyDenied = (context as? Activity)?.let {
            ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.ACCESS_FINE_LOCATION) ||
                ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.ACCESS_COARSE_LOCATION)
        } ?: false
        if (granted) locate(id)
        else if (previouslyDenied || prefs.getBoolean(permissionAskedKey, false)) submitLocation(id, "denied")
        else {
            prefs.edit().putBoolean(permissionAskedKey, true).apply()
            permission.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
        }
    }
    fun associate(id: Int, accept: Boolean) {
        scope.launch {
            busy = true; error = null
            try {
                val body = if (accept) jsonOf("decision" to "accept", "name" to name.trim().ifEmpty { suggestion }.take(60)) else jsonOf("decision" to "decline")
                env.session.client.put("/v1/admin/profile/devices/$id/association", body)
                suppressedDevice = id
                env.session.refreshMe()
            } catch (_: Exception) { error = "Could not save this choice. Please try again." }
            busy = false
        }
    }

    LaunchedEffect(event) {
        if (event != null) share(event)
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
