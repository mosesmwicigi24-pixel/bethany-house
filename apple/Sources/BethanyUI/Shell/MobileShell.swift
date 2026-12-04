#if os(iOS)
import SwiftUI
import BethanyKit

/// iPhone and iPad shell (Steps 4–5).
///
/// iPhone: the console's bottom tab bar (Home, Messages, Me, Production,
/// Orders, More) with a navigation stack per tab; "More" is the full sidebar
/// as a list. iPad: the same `NavigationSplitView` sidebar as the Mac, with
/// a detail column, so the tablet is a workstation rather than a large phone.
public struct MobileShell: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(\.horizontalSizeClass) private var sizeClass

    public init() {}

    public var body: some View {
        Group {
            if !env.session.mayUseApp {
                WorkshopOnlyView()
            } else if sizeClass == .regular {
                PadShell()
            } else {
                PhoneShell()
            }
        }
        .modifier(TailorsTextSizePreference(enabled: env.session.flavor == .tailors))
        .securityPrompts()
        .tracksActivity()
        .overlay(alignment: .bottom) { ToastHost(env.toasts).padding(.bottom, 60) }
        .uiTestRouteField()
        .overlay { BiometricLockOverlay(lock: env.biometrics) { await env.session.signOut(); await env.sessionDidChange() } }
    }
}

struct PhoneShell: View {
    @Environment(AppEnvironment.self) private var env
    @State private var tab: Int = 0
    @State private var paths: [Int: [Route]] = [:]
    @State private var initializedTab = false

    var body: some View {
        let tabs = env.session.flavor.phoneTabs(for: env.session.permissions, home: env.session.home)
        Group {
        if env.session.flavor == .tailors {
            Group {
                if tab == 99 {
                    NavigationStack(path: pathBinding(99)) {
                        MoreList(tabRoutes: Set(tabs.map(\.route))) { paths[99, default: []].append($0) }
                            .navigationDestination(for: Route.self) { RouteView($0) }
                    }.environment(\.currentRoutePath, pathBinding(99))
                } else if tabs.indices.contains(tab) {
                    NavigationStack(path: pathBinding(tab)) {
                        RouteView(tabs[tab].route)
                            .navigationDestination(for: Route.self) { RouteView($0) }
                    }.environment(\.currentRoutePath, pathBinding(tab))
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                HStack(spacing: 0) {
                    ForEach(Array(tabs.enumerated()), id: \.offset) { i, item in
                        tailorTab(item.label, icon: item.icon, color: tabColor(item.route), selected: tab == i) { tab = i }
                    }
                    tailorTab("More", icon: "line.3.horizontal", color: Theme.Palette.brandDeep, selected: tab == 99) { tab = 99 }
                }
                .padding(5)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
                .padding(.horizontal, 12).padding(.bottom, 4)
            }
        } else {
        TabView(selection: $tab) {
            ForEach(Array(tabs.enumerated()), id: \.offset) { i, item in
                NavigationStack(path: pathBinding(i)) {
                    RouteView(item.route)
                        .navigationDestination(for: Route.self) { RouteView($0) }
                }
                .environment(\.currentRoutePath, pathBinding(i))
                .tabItem { Label(item.label, systemImage: item.icon) }
                .tag(i)
            }
            NavigationStack(path: pathBinding(99)) {
                MoreList(tabRoutes: Set(tabs.map(\.route))) { route in
                    paths[99, default: []].append(route)
                }
                    .navigationDestination(for: Route.self) { RouteView($0) }
            }
            .environment(\.currentRoutePath, pathBinding(99))
            .tabItem { Label("More", systemImage: "line.3.horizontal") }
            .tag(99)
        }
        }
        }
        .tint(Theme.Palette.brandDeep)
        .onAppear {
            guard env.session.flavor == .tailors, !initializedTab else { return }
            initializedTab = true
            let initial = env.navigator.selection ?? env.session.home
            if let i = tabs.firstIndex(where: { $0.route == initial }) {
                tab = i
                paths[i] = env.navigator.path
            } else {
                tab = 99
                paths[99] = [initial] + env.navigator.path
            }
        }
        .onChange(of: env.navigator.path) { _, p in
            // Programmatic navigation (push tap, deep link, palette): route into the right tab.
            guard let target = env.navigator.selection else { return }
            if let i = tabs.firstIndex(where: { $0.route == target }) { tab = i; paths[i] = p }
            else { tab = 99; paths[99] = [target] + p }
        }
        .onChange(of: env.navigator.selection) { _, s in
            guard let s else { return }
            if let i = tabs.firstIndex(where: { $0.route == s }) { tab = i; paths[i] = env.navigator.path }
            else { tab = 99; paths[99] = [s] + env.navigator.path }
        }
    }

    private func pathBinding(_ i: Int) -> Binding<[Route]> {
        Binding(get: { paths[i] ?? [] }, set: { paths[i] = $0 })
    }

    private func tabColor(_ route: Route) -> Color {
        switch route {
        case .productionMyTasks: return Theme.Palette.brandDeep
        case .productionCalendar: return Theme.Palette.info
        case .productionOrders: return Theme.Palette.warning
        case .wip: return Theme.Palette.success
        case .clock: return Theme.Palette.accent
        default: return Theme.Palette.brandDeep
        }
    }

    private func tailorTab(_ label: String, icon: String, color: Color, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: icon).font(.system(size: 19, weight: .medium))
                Text(label).font(.caption2).lineLimit(1).minimumScaleFactor(0.75)
            }
            .foregroundStyle(color)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(selected ? color.opacity(0.12) : Color.clear, in: Capsule())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct MoreList: View {
    @Environment(AppEnvironment.self) private var env
    let tabRoutes: Set<Route>
    let open: (Route) -> Void
    @State private var unsent = 0

    private var groups: [NavGroup] {
        let groups = env.session.flavor.groups(for: env.session.permissions)
        guard env.session.flavor == .tailors else { return groups }
        let priority = groups.filter { $0.label == "Production" } + groups.filter { $0.label != "Production" }
        return priority.flatMap { group -> [NavGroup] in
            let items = group.items.filter { !tabRoutes.contains($0.route) }
            guard !items.isEmpty else { return [] }
            if group.label == "Me" {
                let personal: Set<Route> = [.myShifts, .myLeave, .myTimesheet, .myPayslips, .myAdvances]
                let workday = items.filter { !personal.contains($0.route) }
                let timeAndPay = items.filter { personal.contains($0.route) }
                return [NavGroup("My workday", workday), NavGroup("Time & pay", timeAndPay)]
                    .filter { !$0.items.isEmpty }
            }
            return [NavGroup(group.label == "Production" ? "Production" : group.label, items)]
        }
    }

    var body: some View {
        List {
            ForEach(groups) { group in
                Section(group.label) {
                    ForEach(group.items) { item in
                        row(item)
                            .badge(item.route == .peopleRequests ? env.peopleRequests : item.route == .notifications ? env.unreadNotifications : 0)
                    }
                }
            }
            .task { await env.refreshCounts() }
            if env.session.flavor == .tailors {
                Section("App settings") {
                    NavigationLink { TailorsTextSizeSettings() } label: {
                        Label("Text size", systemImage: "textformat.size")
                    }
                }
            }
            Section {
                ForEach(env.session.flavor.userMenu) { item in row(item) }
                Button(role: .destructive) { Task { unsent = await env.requestSignOut() } } label: { Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right") }
            } header: {
                Text(env.session.me?.name ?? "")
            }
        }
        .navigationTitle("More")
        .navigationBarTitleDisplayMode(.inline)
        .listStyle(.insetGrouped)
        .environment(\.defaultMinListRowHeight, Theme.tapTarget)
        .modifier(SignOutGuard(unsent: $unsent))
    }

    private func row(_ item: NavItem) -> some View {
        Button { open(item.route) } label: {
            HStack(spacing: 12) {
                Image(systemName: item.icon)
                    .font(.body)
                    .foregroundStyle(Theme.Palette.brandDeep)
                    .frame(width: 22)
                    .accessibilityHidden(true)
                Text(item.label).font(.subheadline).foregroundStyle(Theme.text)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.textTertiary)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: Theme.tapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
    }
}

struct PadShell: View {
    @Environment(AppEnvironment.self) private var env
    @State private var visibility: NavigationSplitViewVisibility = .automatic
    @State private var unsent = 0
    @State private var showTextSize = false

    var body: some View {
        @Bindable var nav = env.navigator
        NavigationSplitView(columnVisibility: $visibility) {
            List(selection: $nav.selection) {
                ForEach(env.session.flavor.groups(for: env.session.permissions)) { group in
                    Section(group.label) {
                        ForEach(group.items) { item in
                            NavigationLink(value: item.route) { Label(item.label, systemImage: item.icon) }
                                .badge(item.route == .peopleRequests ? env.peopleRequests : item.route == .notifications ? env.unreadNotifications : 0)
                        }
                    }
                }
                if env.session.flavor == .tailors {
                    Section("App settings") {
                        Button { showTextSize = true } label: { Label("Text size", systemImage: "textformat.size") }
                    }
                }
            }
            .task {
                // Every minute while the iPad sidebar is up, as the console's sidebar does.
                while !Task.isCancelled {
                    await env.refreshCounts()
                    try? await Task.sleep(nanoseconds: 60_000_000_000)
                }
            }
            .navigationTitle(env.session.flavor == .tailors ? "Workshop" : "Hub")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        ForEach(env.session.flavor.userMenu) { item in Button(item.label) { env.navigator.go(item.route) } }
                        Divider()
                        Button("Sign out", role: .destructive) { Task { unsent = await env.requestSignOut() } }
                    } label: { Image(systemName: "person.crop.circle") }
                }
            }
        } detail: {
            NavigationStack(path: nav.pathBinding(for: nav.selection)) {
                RouteView(nav.selection ?? env.session.home)
                    .navigationDestination(for: Route.self) { RouteView($0) }
                    .task(id: nav.selection) { await Task.yield(); nav.openPending(in: nav.selection) }
                    .toolbar {
                        // Search reaches orders, customers and products: Bethany Hub's only.
                        if env.session.flavor == .hub {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button { env.navigator.searchPresented = true } label: { Image(systemName: "magnifyingglass") }
                                    .keyboardShortcut("k", modifiers: [.command])
                            }
                        }
                    }
            }
            .id(nav.selection)   // as MacShell: a new section is a new stack
        }
        .sheet(isPresented: $nav.searchPresented) { CommandPalette() }
        .sheet(isPresented: $showTextSize) {
            NavigationStack {
                TailorsTextSizeSettings()
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { showTextSize = false } } }
            }
        }
        .onAppear { if nav.selection == nil { nav.selection = env.session.home } }
        .modifier(SignOutGuard(unsent: $unsent))
    }
}

private enum TailorsTextSize {
    static func dynamicSize(for reference: Double) -> DynamicTypeSize {
        let sizes: [DynamicTypeSize] = [.xSmall, .small, .medium, .large, .xLarge, .xxLarge, .xxxLarge,
                                        .accessibility1, .accessibility2, .accessibility3, .accessibility4, .accessibility5]
        let fraction = min(max((reference - 9) / 27, 0), 1)
        return sizes[Int((fraction * Double(sizes.count - 1)).rounded())]
    }
}

private struct TailorsTextSizePreference: ViewModifier {
    let enabled: Bool
    @Environment(\.dynamicTypeSize) private var systemSize
    @AppStorage("tailors.textSize.useDevice") private var useDevice = true
    @AppStorage("tailors.textSize.reference") private var reference = 17.0
    func body(content: Content) -> some View {
        content.dynamicTypeSize(enabled && !useDevice ? TailorsTextSize.dynamicSize(for: reference) : systemSize)
    }
}

private struct TailorsTextSizeSettings: View {
    @AppStorage("tailors.textSize.useDevice") private var useDevice = true
    @AppStorage("tailors.textSize.reference") private var reference = 17.0
    var body: some View {
        List {
            Section {
                Text("Choose a comfortable size for text throughout Tailors Hub.")
                    .foregroundStyle(Theme.textSecondary)
                Text("Your workshop, at a glance.")
                    .font(useDevice ? .body.weight(.medium) : .system(size: reference, weight: .medium))
                    .padding(.vertical, 6)
            } header: { Text("Preview") }
            Section {
                Toggle("Use device setting", isOn: $useDevice)
                    .tint(Theme.Palette.brandDeep)
                HStack {
                    Text("A").font(.caption)
                    Slider(value: Binding(get: { reference }, set: { reference = $0; useDevice = false }), in: 9...36, step: 1)
                        .tint(Theme.Palette.brandDeep)
                        .accessibilityLabel("Text size reference")
                        .accessibilityValue("\(Int(reference)) points")
                    Text("A").font(.title2)
                }
                HStack {
                    Text("9 pt")
                    Spacer()
                    Text(useDevice ? "Device setting" : "\(Int(reference)) pt sample")
                    Spacer()
                    Text("36 pt")
                }.font(.caption).foregroundStyle(Theme.textSecondary)
            } footer: { Text("The preview uses this point size. App text scales using iOS text styles, so individual labels may have different sizes. Use device setting follows your accessibility preferences.") }
        }
        .navigationTitle("Text size")
        .navigationBarTitleDisplayMode(.inline)
    }
}
#endif
