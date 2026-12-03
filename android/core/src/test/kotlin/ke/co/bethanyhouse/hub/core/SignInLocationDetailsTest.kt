package ke.co.bethanyhouse.hub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SignInLocationDetailsTest {
    @Test fun accountAndReportedDeviceAreAvailableForEveryStatus() {
        for (status in listOf("granted", "denied", "unavailable")) {
            val details = SignInLocationDetails.from(HubJson.parse("""{"status":"$status","account_name":"Amina Example","account_email":"amina@example.test","device":"Android phone · App","latitude":-1.3,"longitude":36.8,"accuracy_m":40}"""))
            assertEquals("Amina Example", details.accountName)
            assertEquals("amina@example.test", details.accountEmail)
            assertEquals("Android phone · App", details.device)
            assertEquals(status, details.status)
            if (status == "granted") assertEquals(-1.3, details.latitude) else {
                assertNull(details.latitude); assertNull(details.longitude); assertNull(details.accuracyMeters)
            }
        }
    }

    @Test fun invalidCoordinatesAreNotDisplayedAsGranted() {
        val details = SignInLocationDetails.from(HubJson.parse("""{"status":"granted","latitude":200,"longitude":36.8}"""))
        assertEquals("unavailable", details.status)
        assertNull(details.latitude)
        assertNull(details.longitude)
    }
}
