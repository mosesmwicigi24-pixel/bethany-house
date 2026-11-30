package ke.co.bethanyhouse.hub.core

import kotlinx.serialization.json.JsonElement

/** Server-authorized, device-reported sign-in details; coordinates are never accepted for non-granted states. */
data class SignInLocationDetails(
    val accountName: String?,
    val accountEmail: String?,
    val device: String?,
    val status: String,
    val latitude: Double?,
    val longitude: Double?,
    val accuracyMeters: Double?,
) {
    companion object {
        fun from(json: JsonElement): SignInLocationDetails {
            val status = json["status"].str ?: "unavailable"
            val lat = json["latitude"].dbl?.takeIf { it.isFinite() && it in -90.0..90.0 }
            val lon = json["longitude"].dbl?.takeIf { it.isFinite() && it in -180.0..180.0 }
            val valid = status == "granted" && lat != null && lon != null
            return SignInLocationDetails(
                accountName = json["account_name"].str?.takeIf { it.isNotBlank() },
                accountEmail = json["account_email"].str?.takeIf { it.isNotBlank() },
                device = json["device"].str?.takeIf { it.isNotBlank() },
                status = if (status == "granted" && !valid) "unavailable" else status,
                latitude = lat.takeIf { valid }, longitude = lon.takeIf { valid },
                accuracyMeters = json["accuracy_m"].dbl?.takeIf { valid && it.isFinite() && it >= 0 },
            )
        }
    }
}
