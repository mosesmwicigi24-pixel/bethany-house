import Foundation

/// Who last signed in on this device (owner, 2026-11-30; the console's
/// lib/returningUser.ts). When a session ends on its own (the idle or shift
/// limit) the sign-in screen greets that person by first name and asks only
/// for the password, not the email again.
///
/// A first name and an email, nothing else: no password, no token, nothing
/// the server trusts. The sign-in that follows is the full one (password,
/// then the two-step code where the account has it; the lockout counts as
/// before). Signing out by hand forgets it, so a shared tablet handed to the
/// next person opens on the ordinary sign-in.
public struct ReturningUser: Equatable, Sendable {
    public let name: String
    public let email: String

    public init(name: String, email: String) {
        self.name = name
        self.email = email
    }

    public init?(me: Me) {
        let email = me.email.trimmingCharacters(in: .whitespaces)
        guard email.contains("@") else { return nil }
        let first = (me.raw["first_name"]?.string ?? "").trimmingCharacters(in: .whitespaces)
        let fallback = me.name.trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init) ?? ""
        let name = first.isEmpty ? fallback : first
        self.init(name: name.replacingOccurrences(of: "\n", with: " "), email: email)
    }

    /// What is kept on the device: the name, a line break, the email.
    public var encoded: String { "\(name)\n\(email)" }

    public init?(encoded: String?) {
        guard let encoded else { return nil }
        let parts = encoded.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, parts[1].contains("@") else { return nil }
        self.init(name: String(parts[0]), email: String(parts[1]))
    }
}
