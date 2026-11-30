import XCTest
@testable import BethanyKit

final class VariantPriceGuidanceTests: XCTestCase {
    private func rows(_ json: String) -> [JSONValue] {
        (try? HubJSON.decoder.decode(JSONValue.self, from: Data(json.utf8)).array) ?? []
    }

    func testSaleGuidanceUsesProductOnlyForMissingVariantCurrency() {
        let product = rows(#"[{"currency_code":"KES","sale_price":null},{"currency_code":"GBP","sale_price":"4.50"}]"#)
        let missingGBP = rows(#"[{"currency_code":"KES","sale_price":null}]"#)
        XCTAssertTrue(VariantPriceGuidance.hasSale(variantPrices: missingGBP, productPrices: product))

        let explicitNoSale = rows(#"[{"currency_code":"KES","sale_price":null},{"currency_code":"gbp","sale_price":null}]"#)
        XCTAssertFalse(VariantPriceGuidance.hasSale(variantPrices: explicitNoSale, productPrices: product))
        let ownSale = rows(#"[{"currency_code":"KES","sale_price":"90.00"},{"currency_code":"GBP","sale_price":null}]"#)
        XCTAssertTrue(VariantPriceGuidance.hasSale(variantPrices: ownSale, productPrices: product))
    }

    func testPriceValidationRefusalsRemainVisible() {
        let errors = ["sku": ["SKU already exists"], "price_override": ["Set a customer exchange rate"], "price_override.kes_price": ["Enter a KES price"]]
        XCTAssertEqual(VariantPriceGuidance.unshownErrors(errors), ["Set a customer exchange rate", "Enter a KES price"])
    }
}
