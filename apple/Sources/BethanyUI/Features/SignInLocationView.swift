import SwiftUI
import BethanyKit

struct SignInLocationEvent: Identifiable { let id: String }

/// The server grants coordinates only to a current super administrator.
struct SignInLocationView: View {
    @Environment(SessionStore.self) private var session
    @Environment(\.dismiss) private var dismiss
    let event: SignInLocationEvent
    @State private var data: JSONValue?
    @State private var loading = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.l) {
            Text("Sign-in location").font(Theme.Font.sectionTitle)
            if loading { ProgressView() }
            else if failed { Text("This location is unavailable or you do not have access to it.") }
            else if let data {
                let status = data["status"]?.string
                if status == "granted", let latitude = data["latitude"]?.double, let longitude = data["longitude"]?.double,
                   latitude.isFinite, longitude.isFinite {
                    Text("Reported by the signing-in device; this location may be approximate.")
                    Text(String(format: "%.5f, %.5f", latitude, longitude)).monospacedDigit()
                    if let accuracy = data["accuracy_m"]?.double { Text("Reported accuracy: approximately \(Int(accuracy.rounded(.up))) metres.").font(Theme.Font.secondary) }
                    if let captured = data["captured_at"]?.date { Text("Reported \(captured.formatted()).").font(Theme.Font.secondary) }
                    if let map = URL(string: "https://www.openstreetmap.org/?mlat=\(latitude)&mlon=\(longitude)#map=14/\(latitude)/\(longitude)") {
                        Link("Open in OpenStreetMap", destination: map)
                        Text("Opening the map shares these coordinates with OpenStreetMap.").font(Theme.Font.secondary).foregroundStyle(Theme.textSecondary)
                    }
                } else if status == "pending" { Text("The device has not shared a location yet.") }
                else if status == "denied" { Text("The device did not grant location permission.") }
                else { Text("Location is unavailable or has expired.") }
            }
            HStack {
                Button("Refresh") { Task { await load() } }.disabled(loading)
                Spacer()
                Button("Close") { dismiss() }.buttonStyle(.primary)
            }
        }
        .padding(Theme.Space.xl).frame(minWidth: 320, maxWidth: 460)
        .task { await load() }
    }

    private func load() async {
        loading = true; failed = false
        defer { loading = false }
        do { data = try await session.client.get("/v1/admin/security/sign-in-locations/\(event.id)").json?["data"] }
        catch { data = nil; failed = true }
    }
}
