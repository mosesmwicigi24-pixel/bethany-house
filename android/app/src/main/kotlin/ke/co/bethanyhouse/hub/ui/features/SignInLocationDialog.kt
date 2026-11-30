package ke.co.bethanyhouse.hub.ui.features

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.util.Locale
import ke.co.bethanyhouse.hub.LocalEnv
import ke.co.bethanyhouse.hub.core.get
import ke.co.bethanyhouse.hub.core.SignInLocationDetails
import kotlinx.serialization.json.JsonElement

/** Coordinates are returned only after the server checks current super-admin access. */
@Composable
internal fun SignInLocationDialog(eventId: String, onClose: () -> Unit) {
    val env = LocalEnv.current
    val snapshot by env.session.snapshot.collectAsStateWithLifecycle()
    val binding = remember(eventId, snapshot.me, snapshot.tokenExpiresAt, snapshot.state) {
        env.session.captureBinding(expectedAccountId = snapshot.me?.id, requireSuperAdmin = true)
    }
    val uriHandler = LocalUriHandler.current
    var data by remember(eventId, binding) { mutableStateOf<JsonElement?>(null) }
    var loading by remember(eventId, binding) { mutableStateOf(true) }
    var failed by remember(eventId, binding) { mutableStateOf(false) }
    var revision by remember(eventId) { mutableIntStateOf(0) }
    LaunchedEffect(eventId, binding, revision) {
        loading = true; failed = false
        if (binding == null) { data = null; failed = true; loading = false; return@LaunchedEffect }
        try {
            val response = env.session.getIfCurrent(binding, "/v1/admin/security/sign-in-locations/$eventId", requireSuperAdmin = true)
            if (response != null && env.session.isCurrentBinding(binding, requireSuperAdmin = true)) data = response.json["data"]
            else { data = null; failed = true }
        }
        catch (_: Exception) { data = null; failed = true }
        loading = false
    }
    val visibleData = data.takeIf { binding != null && env.session.isCurrentBinding(binding, requireSuperAdmin = true) }
    val details = visibleData?.let(SignInLocationDetails::from)
    val lat = details?.latitude
    val lon = details?.longitude
    val valid = details?.status == "granted" && lat != null && lon != null
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Sign-in location") },
        text = { Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (details != null) {
                details.accountName?.let { Text("Account: $it") }
                details.accountEmail?.let { Text(it) }
                details.device?.let { Text("Device (reported): $it") }
            }
            when {
                loading -> Text("Loading location…")
                failed || binding == null || !env.session.isCurrentBinding(binding, requireSuperAdmin = true) -> Text("This location is unavailable or you do not have access to it.")
                valid -> {
                    Text("Reported by the signing-in device; this location may be approximate.")
                    Text(String.format(Locale.ROOT, "%.5f, %.5f", lat, lon))
                    details?.accuracyMeters?.let { Text("Reported accuracy: approximately ${kotlin.math.ceil(it).toInt()} metres.") }
                    TextButton(onClick = { uriHandler.openUri("https://www.openstreetmap.org/?mlat=$lat&mlon=$lon#map=14/$lat/$lon") }) { Text("Open in OpenStreetMap") }
                    Text("Opening the map shares these coordinates with OpenStreetMap.")
                }
                details?.status == "pending" -> Text("The device has not shared a location yet.")
                details?.status == "denied" -> Text("The device did not grant location permission.")
                else -> Text("Location is unavailable or has expired.")
            }
        } },
        confirmButton = { TextButton(onClick = onClose) { Text("Close") } },
        dismissButton = { TextButton(enabled = !loading, onClick = { revision++ }) { Text("Refresh") } },
    )
}
