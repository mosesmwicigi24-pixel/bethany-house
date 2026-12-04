import XCTest
@testable import BethanyKit

/// Who the sign-in screen greets (owner, 2026-11-30): a first name and an
/// email, nothing else.
final class ReturningUserTests: XCTestCase {
    private func json(_ s: String) -> JSONValue { try! HubJSON.decoder.decode(JSONValue.self, from: Data(s.utf8)) }

    func testItIsTakenFromTheSignedInPersonByFirstName() throws {
        let me = try Me(json: json(#"{"id":7,"first_name":"Wanjiru","last_name":"Kamau","email":"wanjiru@example.test","permissions":[],"roles":[]}"#))
        XCTAssertEqual(ReturningUser(me: me), ReturningUser(name: "Wanjiru", email: "wanjiru@example.test"))
    }

    func testOnlyANameAndAnEmailAreKeptAndReadBack() {
        let kept = ReturningUser(name: "Wanjiru", email: "wanjiru@example.test").encoded
        XCTAssertEqual(kept, "Wanjiru\nwanjiru@example.test")
        XCTAssertEqual(ReturningUser(encoded: kept), ReturningUser(name: "Wanjiru", email: "wanjiru@example.test"))
    }

    func testSomethingThatIsNotANameAndAnEmailIsNobody() {
        XCTAssertNil(ReturningUser(encoded: nil))
        XCTAssertNil(ReturningUser(encoded: "no email here"))
        XCTAssertNil(ReturningUser(encoded: "Wanjiru\nnot-an-email"))
    }
}
