package ke.co.bethanyhouse.hub.core

import kotlinx.serialization.json.JsonElement

/** UI guidance only; the server validates the latest sale and currency data. */
object VariantPriceGuidance {
    /** Inherited zero-price placeholders fall back to the product's row. */
    fun hasSale(variantPrices: List<JsonElement>, productPrices: List<JsonElement>, inherits: Boolean): Boolean {
        val own = variantPrices.mapNotNull { row -> row["currency_code"].str?.uppercase()?.let { it to row } }.toMap()
        fun hasSaleValue(row: JsonElement): Boolean = !row["sale_price"].isNull
        if (variantPrices.any { (!inherits || (it["regular_price"].dbl ?: 0.0) > 0.0) && hasSaleValue(it) }) return true
        return productPrices.any { row ->
            val code = row["currency_code"].str?.uppercase()
            val variant = own[code]
            code != null && (variant == null || (inherits && (variant["regular_price"].dbl ?: 0.0) <= 0.0)) && hasSaleValue(row)
        }
    }

    fun unshownErrors(errors: Map<String, List<String>>): List<String> =
        errors.entries.filter { it.key != "sku" && it.key != "variant_name" }
            .sortedBy { it.key }.flatMap { it.value }.distinct()
}
