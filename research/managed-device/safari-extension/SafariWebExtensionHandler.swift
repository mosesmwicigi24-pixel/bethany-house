// Research stub only. Never signs, reads keys or forwards messages.
// A real extension requires independently reviewed authenticated enrollment,
// caller/origin controls, signed-challenge verification and protected key use.
import Foundation
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: ["ok": false, "error": "Device verification unavailable."]]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
