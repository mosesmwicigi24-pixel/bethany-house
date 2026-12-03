package ke.co.bethanyhouse.hub.ui.features.pos

import ke.co.bethanyhouse.hub.core.HubJson
import ke.co.bethanyhouse.hub.core.get
import ke.co.bethanyhouse.hub.core.int
import ke.co.bethanyhouse.hub.core.str
import org.junit.Assert.*
import org.junit.Test

class MeasurementProfileTest {
    @Test fun selectionAndDraftRetainIndependentValuesAndVersions() {
        val product = PosProduct.from(HubJson.parse("""{"id":42,"name":"Cassock","measurement_profiles":{"men":[{"name":"Chest","required":true}],"ladies":[{"name":"Bodice","required":true}]},"measurement_profile_versions":{"men":"m1","ladies":"l1"},"variants":[{"id":3,"price":100,"currency":"KES"}]}"""))!!
        var line = CartLine.from(product, product.variants.first(), true)
        assertTrue(line.missingRequiredMeasurements)
        line = line.chooseMeasurementProfile("men").copy(measurementValues = mapOf("Chest" to "40"))
        line = line.chooseMeasurementProfile("ladies").copy(measurementValues = mapOf("Bodice" to "36"))
        line = CartLine.fromDraft(line.toDraft())!!
        assertFalse(line.missingRequiredMeasurements)
        assertEquals("ladies", line.productionPayload["measurement_profile"].str)
        line = line.chooseMeasurementProfile("men")
        assertEquals("40", line.measurementValues["Chest"])
        assertEquals("m1", line.productionPayload["measurement_profile_version"].str)
    }

    @Test fun restoredSaleKeepsSnapshotAndOriginalItemId() {
        val item = HubJson.parse("""{"id":123,"product_id":42,"is_production":true,"measurement_values":{"Chest":"40","gender":"men"},"measurement_profile_snapshot":{"profile":"men","version":"old","fields":[{"name":"Chest","required":true}]}}""")
        val line = CartLine.fromSaleItem(item, "KES")!!
        assertFalse(line.missingRequiredMeasurements)
        assertEquals(123, line.productionPayload["source_order_item_id"].int)
        assertNull(line.productionPayload["measurement_values"]["gender"])
        assertEquals("old", line.productionPayload["measurement_profile_version"].str)
    }

    @Test fun restoredProfileWithoutSourceIdFailsClosed() {
        val item = HubJson.parse("""{"product_id":42,"is_production":true,"measurement_profile_snapshot":{"profile":"men","version":"old","fields":[]}}""")
        assertTrue(CartLine.fromSaleItem(item, "KES")!!.missingRequiredMeasurements)
    }
}
