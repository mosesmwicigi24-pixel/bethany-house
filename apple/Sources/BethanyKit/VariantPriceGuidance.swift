import Foundation

/// Presentation guidance only. The server remains authoritative for sale
/// and currency validation, including changes that happen while a form is open.
public enum VariantPriceGuidance {
    /// Inherited zero-price placeholders fall back to the product's row.
    public static func hasSale(variantPrices: [JSONValue], productPrices: [JSONValue], inherits: Bool) -> Bool {
        let own = Dictionary(variantPrices.compactMap { row -> (String, JSONValue)? in
            guard let code = row["currency_code"]?.string?.uppercased() else { return nil }
            return (code, row)
        }, uniquingKeysWith: { first, _ in first })
        func hasSaleValue(_ row: JSONValue) -> Bool {
            guard let sale = row["sale_price"] else { return false }
            return !sale.isNull
        }
        if variantPrices.contains(where: { row in
            (!inherits || (row["regular_price"]?.double ?? 0) > 0) && hasSaleValue(row)
        }) { return true }
        return productPrices.contains { row in
            guard let code = row["currency_code"]?.string?.uppercased() else { return false }
            if let variant = own[code], !inherits || (variant["regular_price"]?.double ?? 0) > 0 { return false }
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
