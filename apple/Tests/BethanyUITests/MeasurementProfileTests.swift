import XCTest
import BethanyKit
@testable import BethanyUI

final class MeasurementProfileTests: XCTestCase {
    private func field(_ name: String) -> JSONValue {
        .object(["name": .string(name), "unit": .string("Inches"), "required": .bool(true)])
    }

    func testSelectionAndOfflineRoundTripPreserveBothSheets() throws {
        let json: JSONValue = .object([
            "id": .number(42), "name": .string("Cassock"),
            "measurement_profiles": .object(["men": .array([field("Chest")]), "ladies": .array([field("Bodice")])]),
            "measurement_profile_versions": .object(["men": .string("men-version"), "ladies": .string("ladies-version")]),
        ])
        let product = try XCTUnwrap(PosProduct(json: json))
        var line = CartLine(product: product, variant: PosVariant(json: .object([:]), productId: 42), production: true)
        XCTAssertTrue(line.missingRequiredMeasurements)
        line.chooseMeasurementProfile("men")
        line.measurementValues["Chest"] = "40"
        line.chooseMeasurementProfile("ladies")
        line.measurementValues["Bodice"] = "36"
        let saved = try JSONEncoder().encode(line)
        var restored = try JSONDecoder().decode(CartLine.self, from: saved)
        XCTAssertFalse(restored.missingRequiredMeasurements)
        XCTAssertEqual(restored.productionPayload["measurement_profile"]?.string, "ladies")
        restored.chooseMeasurementProfile("men")
        XCTAssertEqual(restored.measurementValues["Chest"], "40")
        XCTAssertEqual(restored.productionPayload["measurement_profile_version"]?.string, "men-version")
    }

    func testRestoredSaleKeepsOriginalSnapshotAndSourceId() throws {
        let item: JSONValue = .object([
            "id": .number(123), "product_id": .number(42), "is_production": .bool(true),
            "measurement_values": .object(["Chest": .string("40"), "gender": .string("men")]),
            "measurement_profile_snapshot": .object(["profile": .string("men"), "version": .string("old-version"), "fields": .array([field("Chest")])]),
        ])
        let line = try XCTUnwrap(CartLine(saleItem: item, currency: "KES"))
        XCTAssertFalse(line.missingRequiredMeasurements)
        XCTAssertEqual(line.productionPayload["source_order_item_id"]?.int, 123)
        XCTAssertNil(line.productionPayload["measurement_values"]?["gender"])
        XCTAssertEqual(line.productionPayload["measurement_profile_version"]?.string, "old-version")
    }

    func testRestoredProfileWithoutSourceIdCannotBeSubmitted() throws {
        let item: JSONValue = .object(["product_id": .number(42), "is_production": .bool(true), "measurement_profile_snapshot": .object(["profile": .string("men"), "version": .string("v1"), "fields": .array([])])])
        XCTAssertTrue(try XCTUnwrap(CartLine(saleItem: item, currency: "KES")).missingRequiredMeasurements)
    }
}
