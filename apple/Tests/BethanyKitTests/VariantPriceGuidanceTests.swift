import XCTest
@testable import BethanyKit

final class VariantPriceGuidanceTests: XCTestCase {
    private func rows(_ json: String) -> [JSONValue] {
        (try? HubJSON.decoder.decode(JSONValue.self, from: Data(json.utf8)).array) ?? []
    }

    func testSaleGuidanceUsesProductOnlyForMissingVariantCurrency() {
        let product = rows(#"[{"currency_code":"KES","sale_price":null},{"currency_code":"GBP","sale_price":"4.50"}]"#)
        let missingGBP = rows(#"[{"currency_code":"KES","sale_price":null}]"#)
        XCTAssertTrue(VariantPriceGuidance.hasSale(variantPrices: missingGBP, productPrices: product, inherits: true))

        let explicitNoSale = rows(#"[{"currency_code":"KES","regular_price":100,"sale_price":null},{"currency_code":"gbp","regular_price":"9.00","sale_price":null}]"#)
        XCTAssertFalse(VariantPriceGuidance.hasSale(variantPrices: explicitNoSale, productPrices: product, inherits: true))
        let ownSale = rows(#"[{"currency_code":"KES","sale_price":"90.00"},{"currency_code":"GBP","sale_price":null}]"#)
        XCTAssertTrue(VariantPriceGuidance.hasSale(variantPrices: ownSale, productPrices: product, inherits: false))
        let placeholder = rows(#"[{"currency_code":"gbp","regular_price":"0.00","sale_price":null}]"#)
        XCTAssertTrue(VariantPriceGuidance.hasSale(variantPrices: placeholder, productPrices: product, inherits: true))
        XCTAssertFalse(VariantPriceGuidance.hasSale(variantPrices: placeholder, productPrices: product, inherits: false))
    }

    func testPriceValidationRefusalsRemainVisible() {
        let errors = ["sku": ["SKU already exists"], "price_override": ["Set a customer exchange rate"], "price_override.kes_price": ["Enter a KES price"]]
        XCTAssertEqual(VariantPriceGuidance.unshownErrors(errors), ["Set a customer exchange rate", "Enter a KES price"])
    }
}
