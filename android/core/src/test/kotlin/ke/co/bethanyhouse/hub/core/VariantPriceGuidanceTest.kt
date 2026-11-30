package ke.co.bethanyhouse.hub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class VariantPriceGuidanceTest {
    private fun rows(json: String) = HubJson.parse(json)["prices"].records

    @Test fun saleGuidanceUsesProductOnlyForMissingVariantCurrency() {
        val product = rows("""{"prices":[{"currency_code":"KES","sale_price":null},{"currency_code":"GBP","sale_price":"4.50"}]}""")
        val missing = rows("""{"prices":[{"currency_code":"KES","sale_price":null}]}""")
        assertTrue(VariantPriceGuidance.hasSale(missing, product, inherits = true))

        val explicitNoSale = rows("""{"prices":[{"currency_code":"KES","regular_price":100,"sale_price":null},{"currency_code":"gbp","regular_price":"9.00","sale_price":null}]}""")
        assertFalse(VariantPriceGuidance.hasSale(explicitNoSale, product, inherits = true))
        val ownSale = rows("""{"prices":[{"currency_code":"KES","sale_price":"90.00"},{"currency_code":"GBP","sale_price":null}]}""")
        assertTrue(VariantPriceGuidance.hasSale(ownSale, product, inherits = false))
        val placeholder = rows("""{"prices":[{"currency_code":"gbp","regular_price":"0.00","sale_price":null}]}""")
        assertTrue(VariantPriceGuidance.hasSale(placeholder, product, inherits = true))
        assertFalse(VariantPriceGuidance.hasSale(placeholder, product, inherits = false))
    }

    @Test fun priceValidationRefusalsRemainVisible() {
        val errors = mapOf("sku" to listOf("SKU already exists"), "price_override" to listOf("Set a customer exchange rate"), "price_override.kes_price" to listOf("Enter a KES price"))
        assertEquals(listOf("Set a customer exchange rate", "Enter a KES price"), VariantPriceGuidance.unshownErrors(errors))
    }
}
