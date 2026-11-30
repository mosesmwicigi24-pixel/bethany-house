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
import java.util.Locale
import ke.co.bethanyhouse.hub.LocalEnv
import ke.co.bethanyhouse.hub.core.dbl
import ke.co.bethanyhouse.hub.core.get
import ke.co.bethanyhouse.hub.core.str
import kotlinx.serialization.json.JsonElement

/** Coordinates are returned only after the server checks current super-admin access. */
@Composable
internal fun SignInLocationDialog(eventId: String, onClose: () -> Unit) {
    val env = LocalEnv.current
    val uriHandler = LocalUriHandler.current
    var data by remember(eventId) { mutableStateOf<JsonElement?>(null) }
    var loading by remember(eventId) { mutableStateOf(true) }
    var failed by remember(eventId) { mutableStateOf(false) }
    var revision by remember(eventId) { mutableIntStateOf(0) }
    LaunchedEffect(eventId, revision) {
        loading = true; failed = false
        try { data = env.client.get("/v1/admin/security/sign-in-locations/$eventId").json["data"] }
        catch (_: Exception) { data = null; failed = true }
        loading = false
    }
    val lat = data["latitude"].dbl
    val lon = data["longitude"].dbl
    val valid = data["status"].str == "granted" && lat != null && lon != null && lat.isFinite() && lon.isFinite()
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Sign-in location") },
        text = { Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            when {
                loading -> Text("Loading location…")
                failed -> Text("This location is unavailable or you do not have access to it.")
                valid -> {
                    Text("Reported by the signing-in device; this location may be approximate.")
                    Text(String.format(Locale.ROOT, "%.5f, %.5f", lat, lon))
                    data["accuracy_m"].dbl?.let { Text("Reported accuracy: approximately ${kotlin.math.ceil(it).toInt()} metres.") }
                    TextButton(onClick = { uriHandler.openUri("https://www.openstreetmap.org/?mlat=$lat&mlon=$lon#map=14/$lat/$lon") }) { Text("Open in OpenStreetMap") }
                    Text("Opening the map shares these coordinates with OpenStreetMap.")
                }
                data["status"].str == "pending" -> Text("The device has not shared a location yet.")
                data["status"].str == "denied" -> Text("The device did not grant location permission.")
                else -> Text("Location is unavailable or has expired.")
            }
        } },
        confirmButton = { TextButton(onClick = onClose) { Text("Close") } },
        dismissButton = { TextButton(enabled = !loading, onClick = { revision++ }) { Text("Refresh") } },
    )
}
