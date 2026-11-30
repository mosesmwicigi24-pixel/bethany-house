import SwiftUI
import BethanyKit

/// Post-authentication prompts. A browser/app-install ID is a signal, not proof of hardware.
struct SignInDevicePrompts: View {
    @Environment(SessionStore.self) private var session
    @State private var location = LocationService()
    @State private var suppressedEvent = ""
    @State private var suppressedDevice = ""
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?

    private var eventId: String? {
        guard let id = session.me?.raw["_location_capture"]?["event_id"]?.string,
              UUID(uuidString: id) != nil, id != suppressedEvent else { return nil }
        return id
    }
    private var device: JSONValue? {
        guard let me = session.me, let d = me.currentDevice, d["association_status"]?.string == "pending",
              let id = d["id"]?.int, "\(me.id):\(id)" != suppressedDevice else { return nil }
        return d
    }
    private var suggestedName: String {
        let first = session.me?.name.split(separator: " ").first.map(String.init) ?? "My"
        return "\(first)'s \(device?["kind_label"]?.string ?? "device")"
    }

    var body: some View {
        Group {
        if eventId == nil, let device, let id = device["id"]?.int, let account = session.me?.id {
            panel {
                Text("Associate this device?").font(Theme.Font.sectionTitle)
                Text("You signed in using \(device["facts"]?.string ?? "this device"). Would you like to associate this app installation with your account?")
                TextField(suggestedName, text: $name).textFieldStyle(.roundedBorder)
                Text("The name is for your account. Reinstalling the app may make it appear new. This does not change your sign-in security.").font(Theme.Font.secondary).foregroundStyle(Theme.textSecondary)
                if let error { Text(error).foregroundStyle(Theme.Palette.danger).font(Theme.Font.secondary) }
                Button("Associate device") { Task { await associate(id, account: account, accept: true) } }.buttonStyle(.primary).disabled(busy || (!name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && name.trimmingCharacters(in: .whitespacesAndNewlines).count < 2))
                Button("Don’t associate") { Task { await associate(id, account: account, accept: false) } }.disabled(busy)
                Button("Not now") { suppressedDevice = "\(account):\(id)"; error = nil }.disabled(busy)
            }
        }
        }
        .task(id: eventId) {
            guard let eventId, let account = session.me?.id,
                  let context = session.captureSession(expectedAccountID: account) else { return }
            await shareLocation(eventId, context: context)
        }
    }

    private func panel<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        ZStack {
            Rectangle().fill(.ultraThinMaterial).ignoresSafeArea()
            VStack(alignment: .leading, spacing: Theme.Space.l, content: content)
                .padding(Theme.Space.xl).frame(maxWidth: 420)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: Theme.Radius.sheet, style: .continuous)).shadow(radius: 24)
        }
    }

    private func shareLocation(_ event: String, context: SessionContext) async {
        guard session.isCurrent(context), session.me?.raw["_location_capture"]?["event_id"]?.string == event else { return }
        busy = true; error = nil
        let permissionAskedKey = "bh.signInLocationPermissionAsked"
        if location.authorization == .notDetermined {
            if !SignInLocationPermissionPolicy.shouldRequest(authorizationUndetermined: true, requestedPreviously: UserDefaults.standard.bool(forKey: permissionAskedKey)) {
                busy = false
                await submitLocation(event, context: context, body: ["status": .string("unavailable")])
                return
            }
            UserDefaults.standard.set(true, forKey: permissionAskedKey)
        }
        let fix = await location.currentFix(timeout: .seconds(12))
        guard session.isCurrent(context), session.me?.raw["_location_capture"]?["event_id"]?.string == event else { busy = false; return }
        var body: [String: JSONValue] = ["status": .string(location.isDenied ? "denied" : "unavailable")]
        if let fix {
            body = ["status": .string("granted"), "latitude": .number(fix.latitude), "longitude": .number(fix.longitude),
                    "accuracy_m": .number(fix.accuracy), "captured_at": .string(HubDates.iso8601.string(from: fix.timestamp))]
        }
        busy = false
        await submitLocation(event, context: context, body: body)
    }

    private func submitLocation(_ event: String, context: SessionContext, body: [String: JSONValue]) async {
        guard session.isCurrent(context), session.me?.raw["_location_capture"]?["event_id"]?.string == event else { return }
        busy = true; error = nil
        do {
            let request = APIClient.Request(.put, "/v1/admin/profile/sign-in-location/\(event)", body: .json(.object(body)))
            guard try await session.sendIfCurrent(context, request: request) != nil else { busy = false; return }
            suppressedEvent = event
            await session.refreshMe()
        } catch { if session.isCurrent(context) { suppressedEvent = event; self.error = "Could not record the location. You can continue." } }
        busy = false
    }

    private func associate(_ id: Int, account: Int, accept: Bool) async {
        guard let context = session.captureSession(expectedAccountID: account),
              session.me?.currentDevice?["id"]?.int == id else { return }
        busy = true; error = nil
        var body: [String: JSONValue] = ["decision": .string(accept ? "accept" : "decline")]
        if accept { body["name"] = .string(String((name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? suggestedName : name.trimmingCharacters(in: .whitespacesAndNewlines)).prefix(60))) }
        do {
            let request = APIClient.Request(.put, "/v1/admin/profile/devices/\(id)/association", body: .json(.object(body)))
            guard try await session.sendIfCurrent(context, request: request) != nil else { busy = false; return }
            suppressedDevice = "\(account):\(id)"
            await session.refreshMe()
        } catch { if session.isCurrent(context) { self.error = "Could not save this choice. Please try again." } }
        busy = false
    }
}
