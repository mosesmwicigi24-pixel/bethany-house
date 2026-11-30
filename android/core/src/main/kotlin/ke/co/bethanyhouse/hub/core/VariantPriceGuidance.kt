package ke.co.bethanyhouse.hub.core

import kotlinx.serialization.json.JsonElement

/** UI guidance only; the server validates the latest sale and currency data. */
object VariantPriceGuidance {
    /** A product row is a fallback only when the variant has no row for its currency. */
    fun hasSale(variantPrices: List<JsonElement>, productPrices: List<JsonElement>): Boolean {
        val ownCodes = variantPrices.mapNotNull { it["currency_code"].str?.uppercase() }.toSet()
        fun hasSaleValue(row: JsonElement): Boolean = !row["sale_price"].isNull
        if (variantPrices.any(::hasSaleValue)) return true
        return productPrices.any { row ->
            val code = row["currency_code"].str?.uppercase()
            code != null && code !in ownCodes && hasSaleValue(row)
        }
    }

    fun unshownErrors(errors: Map<String, List<String>>): List<String> =
        errors.entries.filter { it.key != "sku" && it.key != "variant_name" }
            .sortedBy { it.key }.flatMap { it.value }.distinct()
}
