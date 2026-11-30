import Foundation

/// Presentation guidance only. The server remains authoritative for sale
/// and currency validation, including changes that happen while a form is open.
public enum VariantPriceGuidance {
    /// A parent currency supplies the current sale only when the variant has
    /// no row for that currency; a variant row with no sale must not inherit it.
    public static func hasSale(variantPrices: [JSONValue], productPrices: [JSONValue]) -> Bool {
        let ownCodes = Set(variantPrices.compactMap { $0["currency_code"]?.string?.uppercased() })
        func hasSaleValue(_ row: JSONValue) -> Bool {
            guard let sale = row["sale_price"] else { return false }
            return !sale.isNull
        }
        if variantPrices.contains(where: hasSaleValue) { return true }
        return productPrices.contains { row in
            guard let code = row["currency_code"]?.string?.uppercased(), !ownCodes.contains(code) else { return false }
            return hasSaleValue(row)
        }
    }

    /// Display every server validation message not already attached to an
    /// ordinary field, including compound price-override refusals.
    public static func unshownErrors(_ errors: [String: [String]]) -> [String] {
        errors.filter { !["sku", "variant_name"].contains($0.key) }
            .sorted { $0.key < $1.key }.flatMap(\.value)
    }
}
