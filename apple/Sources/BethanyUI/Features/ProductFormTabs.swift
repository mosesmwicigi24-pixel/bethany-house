import SwiftUI
import BethanyKit
import AVKit

// Product form tabs that act on a saved product: images and video,
// variants (with generate-from-attributes), and the bill of materials.

// MARK: - Images & video

struct ProductImagesTab: View {
    @Environment(AppEnvironment.self) private var env
    let productId: Int
    let product: JSONValue
    let reload: () -> Void
    @State private var busy = false
    @State private var videoStatus: String?
    /// Upload progress 0…1 while a clip goes up; nil when idle (#563).
    @State private var progress = UploadProgressBox()
    private var videoProgress: Double? { progress.value }

    private var canEdit: Bool { env.session.can("products.edit") }
    private var images: [JRow] { jrows(product["images"]) }

    var body: some View {
        SectionCard("Images") {
            if images.isEmpty, let v = product["video_url"]?.string, !v.isEmpty {
                // A clip with no photo: the storefront cards need a still to play
                // over, and the website fills the gap with its own built-in photos
                // (or a placeholder) — none of which live in the Hub.
                VStack(alignment: .leading, spacing: 2) {
                    Text("This product has a video but no photos in the Hub.").font(Theme.Font.caption.weight(.semibold))
                    Text("Until you upload photos here, the website shows its own built-in photos for it (or a placeholder). Photos you upload replace those everywhere, and the video plays over the first one.").font(Theme.Font.caption)
                }
                .foregroundStyle(Theme.Palette.amber)
                .padding(Theme.Space.s)
                .background(Theme.Palette.amberSoft, in: RoundedRectangle(cornerRadius: 8))
            }
            if images.isEmpty { Text("No images yet.").font(Theme.Font.secondary).foregroundStyle(Theme.textTertiary) }
            ForEach(Array(images.enumerated()), id: \.element.id) { index, img in
                HStack(spacing: Theme.Space.m) {
                    RemoteImage(url: img.str("thumbnail_url") ?? img.str("image_url"), size: 64)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack { Text(img.str("alt_text") ?? "Image \(index + 1)").font(Theme.Font.body); if img["is_primary"]?.bool == true { StatusBadge("primary", tone: .success) } }
                        Text("Order \(img.int("sort_order") ?? index)").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                    }
                    Spacer()
                    if canEdit, let iid = img.int("id") {
                        Button { Task { await move(index, -1) } } label: { Image(systemName: "arrow.up") }.disabled(index == 0 || busy)
                        Button { Task { await move(index, 1) } } label: { Image(systemName: "arrow.down") }.disabled(index >= images.count - 1 || busy)
                        if img["is_primary"]?.bool != true { Button("Make primary") { Task { await put("images/\(iid)/primary", "Primary image updated") } }.disabled(busy) }
                        ConfirmButton("Delete image", message: "The image is removed from the product.", destructive: true, action: { await delete("images/\(iid)", "Image deleted") }) { Image(systemName: "trash") }
                    }
                }
                .font(Theme.Font.secondary)
                .padding(.vertical, 4)
                Divider()
            }
            if canEdit {
                AttachmentPicker(label: busy ? "Uploading…" : "Add images (up to 10) — or drop photos here", types: [.image], allowsMultiple: true) { files in Task { await upload(files) } }.disabled(busy).font(Theme.Font.secondary)
            }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard canEdit, !busy else { return false }
            let files = urls.compactMap(UploadFile.load).filter { $0.mime.hasPrefix("image/") }
            guard !files.isEmpty else { return false }
            Task { await upload(files) }
            return true
        }
        SectionCard("Video") {
            let status = videoStatus ?? product["video_status"]?.string
            if let p = videoProgress {
                // The file is still going up: a bar with a number says "keep this open".
                VStack(alignment: .leading, spacing: 4) {
                    HStack { Text(p < 1 ? "Uploading…" : "Upload complete — handing over for conversion…").font(Theme.Font.secondary); Spacer(); Text("\(Int((p * 100).rounded()))%").font(Theme.Font.secondary).monospacedDigit().foregroundStyle(Theme.textSecondary) }
                    ProgressView(value: p).tint(Theme.Palette.brand)
                    Text("Keep the app open until the upload finishes.").font(Theme.Font.caption).foregroundStyle(Theme.textTertiary)
                }
            } else if let url = product["video_url"]?.string, !url.isEmpty, status == nil, let clip = URL(string: url) {
                HStack(alignment: .top, spacing: Theme.Space.m) {
                    // Sized like a product tile, so it reads as the clip a shopper sees on the card.
                    VideoPlayer(player: AVPlayer(url: clip))
                        .frame(width: 160, height: 200)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Shoppers see this on the product card and as the first slide of the gallery.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                        Link("Open the clip", destination: clip).font(Theme.Font.caption)
                    }
                }
            }
            if status == "processing" { Label("Converting for the web — it will appear here shortly.", systemImage: "clock").font(Theme.Font.secondary).foregroundStyle(Theme.Palette.amber) }
            if status == "failed" { Label("The last conversion failed. Upload the clip again.", systemImage: "exclamationmark.triangle").font(Theme.Font.secondary).foregroundStyle(Theme.Palette.danger) }
            if product["video_url"]?.string == nil && status == nil { Text("No clip. One short clip per product (hover-to-play on storefront cards); uploading again replaces it.").font(Theme.Font.secondary).foregroundStyle(Theme.textTertiary) }
            if canEdit {
                HStack {
                    AttachmentPicker(label: "Upload video (or drop a clip here)", types: [.movie, .mpeg4Movie, .quickTimeMovie], camera: false) { files in if let f = files.first { Task { await uploadVideo(f) } } }
                    if product["video_url"]?.string != nil || status != nil {
                        ConfirmButton("Remove video", message: "The clip is removed from the product.", destructive: true, action: { await delete("video", "Video removed") }) { Text("Remove") }
                    }
                }
                .font(Theme.Font.secondary).disabled(busy)
            }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard canEdit, !busy, videoProgress == nil, let f = urls.first.flatMap(UploadFile.load) else { return false }
            Task { await uploadVideo(f) }
            return true
        }
        .task(id: product["video_status"]?.string) { await pollVideo() }
    }

    private func upload(_ files: [UploadFile]) async {
        busy = true; defer { busy = false }
        let parts = files.prefix(10).map { $0.part(name: "images[]") }
        do { _ = try await env.session.client.send(APIClient.Request(.post, "/v1/admin/products/\(productId)/images", body: .multipart(Array(parts)))); env.toasts.show("\(parts.count) image(s) uploaded"); reload() } catch { env.toasts.error(error) }
    }

    private func move(_ index: Int, _ delta: Int) async {
        var ids = images.compactMap { $0.int("id") }
        let to = index + delta
        guard ids.indices.contains(index), ids.indices.contains(to) else { return }
        ids.swapAt(index, to)
        let body: JSONValue = .object(["images": .array(ids.enumerated().map { .object(["id": .number(Double($0.element)), "sort_order": .number(Double($0.offset))]) })])
        busy = true; defer { busy = false }
        do { _ = try await env.session.client.put("/v1/admin/products/\(productId)/images/reorder", json: body); reload() } catch { env.toasts.error(error) }
    }

    private func put(_ path: String, _ msg: String) async {
        do { _ = try await env.session.client.put("/v1/admin/products/\(productId)/\(path)"); env.toasts.show(msg); reload() } catch { env.toasts.error(error) }
    }
    private func delete(_ path: String, _ msg: String) async {
        do { _ = try await env.session.client.delete("/v1/admin/products/\(productId)/\(path)"); env.toasts.show(msg); videoStatus = nil; reload() } catch { env.toasts.error(error) }
    }

    /// The hub keeps only the first few seconds of a clip (backend/config/video.php
    /// `max_seconds`, 6); said before upload, as the console does.
    static let videoMaxSeconds = 6.0

    private func uploadVideo(_ f: UploadFile) async {
        guard ["mp4", "mov", "m4v", "webm"].contains((f.name as NSString).pathExtension.lowercased()) else {
            env.toasts.show("Upload an MP4, MOV, M4V or WebM clip.", tone: .danger); return
        }
        if let seconds = await Self.clipSeconds(f), seconds > Self.videoMaxSeconds + 0.5 {
            env.toasts.show("This clip is \(Int(seconds.rounded())) seconds — only the first \(Int(Self.videoMaxSeconds)) are kept. Trim it first if the best shot comes later.", tone: .info)
        }
        busy = true; progress.value = 0
        defer { busy = false; progress.value = nil }
        do {
            var req = APIClient.Request(.post, "/v1/admin/products/\(productId)/video", body: .multipart([f.part(name: "video")]))
            let box = progress
            req.uploadProgress = { p in Task { @MainActor in if box.value != nil { box.value = p } } }
            let r = try await env.session.client.send(req)
            videoStatus = r.json?["video_status"]?.string ?? "processing"
            env.toasts.show(r.json?["message"]?.string ?? "Video uploaded")
            await pollVideo()
        } catch { env.toasts.error(error) }
    }

    /// A local clip's length, read from its metadata; nil when it cannot be read (the upload still goes ahead).
    private static func clipSeconds(_ f: UploadFile) async -> Double? {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString)-\(f.name)")
        guard (try? f.data.write(to: tmp)) != nil else { return nil }
        defer { try? FileManager.default.removeItem(at: tmp) }
        guard let d = try? await AVURLAsset(url: tmp).load(.duration) else { return nil }
        let s = CMTimeGetSeconds(d)
        return s.isFinite ? s : nil
    }

    /// GET /products/{id}/video until video_status settles (null) or fails.
    private func pollVideo() async {
        guard (videoStatus ?? product["video_status"]?.string) == "processing" else { return }
        for _ in 0..<40 {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled, let j = try? await env.session.client.get("/v1/admin/products/\(productId)/video", background: true).json else { return }
            let s = j["video_status"]?.string
            videoStatus = s
            if s != "processing" { reload(); return }
        }
    }
}

/// Upload progress, written from the network delegate's callbacks on the main actor.
@MainActor @Observable
final class UploadProgressBox {
    var value: Double?
}

// MARK: - Variants

struct ProductVariantsTab: View {
    @Environment(AppEnvironment.self) private var env
    let productId: Int
    let product: JSONValue
    let currencies: [String]
    let reload: () -> Void
    @State private var editing: JSONItem?
    @State private var adding = false
    @State private var generating = false

    private var canEdit: Bool { env.session.can("products.edit") }
    private var canCost: Bool { env.session.can("products.view_cost") }
    private var canEditCost: Bool { canCost && env.session.can("products.edit_cost") }

    var body: some View {
        SectionCard("Variants") {
            let rows = jrows(product["variants"])
            if rows.isEmpty { Text("No variants. Define attributes (Size, Colour…) and generate every combination, or add one by hand.").font(Theme.Font.secondary).foregroundStyle(Theme.textTertiary) }
            ForEach(rows) { v in
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack { Text(v.str("variant_name") ?? "").font(Theme.Font.body); if v["is_default"]?.bool == true { StatusBadge("default", tone: .info) }; if v["price_override_mode"]?.string == "custom" { StatusBadge("custom price", tone: .info) }; if v["is_active"]?.bool == false { StatusBadge("inactive", tone: .neutral) } }
                        Text("\(v.str("sku") ?? "") · \(jpairs(v["attributes"]).map { "\($0.key): \($0.value.string ?? "")" }.joined(separator: ", "))").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                        Text(jrows(v["prices"]).map { p in "\(fmtMoney(p["regular_price"], currency: p.str("currency_code") ?? "")) " + (p["sale_price"].flatMap { $0.isNull ? nil : "(sale \(fmtMoney($0, currency: p.str("currency_code") ?? "")))" } ?? "") }.joined(separator: " · ")).font(Theme.Font.caption)
                        if canCost, let kes = jrows(v["prices"]).first(where: { $0.str("currency_code") == "KES" }), let c = kes["cost_price"], !c.isNull { Text("Cost \(fmtMoney(c, currency: "KES"))").font(Theme.Font.caption).foregroundStyle(Theme.textTertiary) }
                    }
                    Spacer()
                    if canEdit, let vid = v.int("id") {
                        Button("Edit") { editing = JSONItem(json: v.json) }
                        ConfirmButton("Delete variant", message: "A variant that has been ordered cannot be deleted.", destructive: true, action: { await delete(vid) }) { Image(systemName: "trash") }
                    }
                }
                .font(Theme.Font.secondary).padding(.vertical, 4)
                Divider()
            }
            if canEdit {
                HStack { Button("Add variant") { adding = true }; Button("Generate from attributes") { generating = true } }.font(Theme.Font.secondary)
            }
        }
        .sheet(isPresented: $adding) { ProductVariantSheet(productId: productId, existing: nil, productPrices: product["prices"]?.array ?? [], currencies: priceCurrencies, canCost: canEditCost) { adding = false; reload() } }
        .sheet(item: $editing) { e in ProductVariantSheet(productId: productId, existing: e.json, productPrices: product["prices"]?.array ?? [], currencies: priceCurrencies, canCost: canEditCost) { editing = nil; reload() } }
        .sheet(isPresented: $generating) { VariantGeneratorSheet(productId: productId, productSku: product["sku"]?.string ?? "SKU", productPrices: product["prices"]?.array ?? [], currencies: priceCurrencies, canCost: canEditCost) { generating = false; reload() } }
    }

    private var priceCurrencies: [String] {
        var codes = currencies
        for p in product["prices"]?.array ?? [] { if let c = p["currency_code"]?.string, !codes.contains(c) { codes.append(c) } }
        if !codes.contains("KES") { codes.insert("KES", at: 0) }
        return codes
    }

    private func delete(_ vid: Int) async {
        do { _ = try await env.session.client.delete("/v1/admin/products/\(productId)/variants/\(vid)"); env.toasts.show("Variant deleted"); reload() } catch { env.toasts.error(error) }
    }
}

struct VariantPrice: Identifiable { let id = UUID(); let currency: String; var regular = ""; var sale = ""; var cost = "" }

func variantPricesJSON(_ prices: [VariantPrice], canCost: Bool) -> JSONValue {
    .array(prices.compactMap { p in
        guard let reg = jnum(p.regular) else { return nil }
        var o: [String: JSONValue] = ["currency_code": .string(p.currency), "regular_price": reg, "sale_price": jnum(p.sale) ?? .null]
        if canCost && p.currency == "KES" { o["cost_price"] = jnum(p.cost) ?? .null }
        return .object(o)
    })
}

struct ProductVariantSheet: View {
    @Environment(AppEnvironment.self) private var env
    let productId: Int
    let existing: JSONValue?
    let productPrices: [JSONValue]
    let currencies: [String]
    let canCost: Bool
    let done: () -> Void
    @State private var sku = ""
    @State private var name = ""
    @State private var autoName = true
    @State private var attrs: [(String, String)] = [("Size", ""), ("Colour", "")]
    @State private var weight = ""
    @State private var isDefault = false
    @State private var isActive = true
    @State private var prices: [VariantPrice] = []
    @State private var priceMode = "inherit"
    @State private var initialPriceMode = "inherit"
    @State private var overrideKes = ""
    @State private var initialOverrideKes = ""
    @State private var clearSale = false
    @State private var error: APIError?
    @State private var busy = false

    var body: some View {
        BHFormSheet(existing == nil ? "New variant" : "Edit variant", primary: existing == nil ? "Create" : "Save", busy: busy, disabled: sku.isEmpty || (!autoName && name.isEmpty) || invalidOverride, action: save) {
            FieldBox("SKU *", error: error?.errors["sku"]?.first) { TextField("", text: $sku).textFieldStyle(.roundedBorder) }
            if existing == nil { Toggle("Compose the name from product + attributes (server)", isOn: $autoName).font(Theme.Font.secondary) }
            if !autoName || existing != nil { FieldBox("Variant name", error: error?.errors["variant_name"]?.first) { TextField("", text: $name).textFieldStyle(.roundedBorder) } }
            Text("Attributes").font(Theme.Font.secondary.weight(.semibold))
            ForEach(attrs.indices, id: \.self) { i in
                HStack {
                    TextField("Attribute", text: Binding(get: { attrs[i].0 }, set: { attrs[i].0 = $0 })).textFieldStyle(.roundedBorder).frame(width: 120)
                    TextField("Value", text: Binding(get: { attrs[i].1 }, set: { attrs[i].1 = $0 })).textFieldStyle(.roundedBorder)
                    Button { attrs.remove(at: i) } label: { Image(systemName: "minus.circle") }.buttonStyle(.plain).foregroundStyle(Theme.Palette.danger)
                }
            }
            Button { attrs.append(("", "")) } label: { Label("Add attribute", systemImage: "plus") }.font(Theme.Font.secondary)
            HStack { FieldBox("Weight (kg)") { DecimalField("", text: $weight) }; Toggle("Default", isOn: $isDefault); Toggle("Active", isOn: $isActive) }.font(Theme.Font.secondary)
            Text("Selling price").font(Theme.Font.secondary.weight(.semibold))
            if hasProductKesPrice {
                if existing == nil {
                    Text("This variant uses the product price. After creating it, edit the variant to set its own price.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                } else {
                    Picker("Price source", selection: $priceMode) {
                        Text("Product price").tag("inherit")
                        Text("Custom price").tag("custom")
                    }.pickerStyle(.segmented)
                    if priceMode == "custom" {
                        FieldBox("Custom price (KES)") { DecimalField("KES", text: $overrideKes) }
                        Text("Saving recalculates this variant's prices in all currencies using the current customer rates.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                        Text("Separate product-wide promotions may still apply.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                        if hasSale && overrideChanged {
                            Toggle("Remove this variant's existing sale when the price change is applied", isOn: $clearSale).font(Theme.Font.caption)
                        }
                    } else {
                        Text("This variant follows the product's price and sale. Choose Custom price to enter a different amount.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                    }
                    Text("If approval is required, current prices remain in effect until approved.").font(Theme.Font.caption).foregroundStyle(Theme.textTertiary)
                }
                if canCost, let i = prices.firstIndex(where: { $0.currency == "KES" }) {
                    FieldBox("Cost (KES)") { DecimalField("Cost", text: $prices[i].cost) }
                }
            } else {
                Text("Add a KES price to the product to enable a custom variant override.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                if existing != nil {
                    Text(prices.filter { !$0.regular.isEmpty }.map { "\($0.currency) \($0.regular)" }.joined(separator: " · ")).font(Theme.Font.caption)
                    if canCost, let i = prices.firstIndex(where: { $0.currency == "KES" }) {
                        FieldBox("Cost (KES)") { DecimalField("Cost", text: $prices[i].cost) }
                    }
                } else {
                    ForEach($prices) { $p in
                        HStack {
                            Text(p.currency).frame(width: 44, alignment: .leading)
                            DecimalField("Regular", text: $p.regular); DecimalField("Sale", text: $p.sale)
                            if canCost && p.currency == "KES" { DecimalField("Cost", text: $p.cost) }
                        }.font(Theme.Font.secondary)
                    }
                }
            }
            if let e = error {
                if e.errors.isEmpty {
                    Text(e.message).font(Theme.Font.secondary).foregroundStyle(Theme.Palette.danger)
                } else {
                    let messages = VariantPriceGuidance.unshownErrors(e.errors)
                    ForEach(Array(messages.enumerated()), id: \.offset) { _, message in
                        Text(message).font(Theme.Font.secondary).foregroundStyle(Theme.Palette.danger)
                    }
                }
            }
        }
        .onAppear {
            prices = currencies.map { currency in
                let p = productPrices.first { $0["currency_code"]?.string == currency }
                return VariantPrice(currency: currency, regular: p?["regular_price"]?.string ?? "", sale: p?["sale_price"].flatMap { $0.isNull ? nil : $0.string } ?? "")
            }
            guard let v = existing else { return }
            sku = v["sku"]?.string ?? ""; name = v["variant_name"]?.string ?? ""; autoName = false
            attrs = jpairs(v["attributes"]).map { ($0.key, $0.value.string ?? "") }
            weight = v["weight"].flatMap { $0.isNull ? nil : $0.string } ?? ""; isDefault = v["is_default"]?.bool ?? false; isActive = v["is_active"]?.bool ?? true
            for p in v["prices"]?.array ?? [] {
                if let i = prices.firstIndex(where: { $0.currency == p["currency_code"]?.string }) {
                    prices[i].regular = p["regular_price"]?.string ?? ""; prices[i].sale = p["sale_price"].flatMap { $0.isNull ? nil : $0.string } ?? ""; prices[i].cost = p["cost_price"].flatMap { $0.isNull ? nil : $0.string } ?? ""
                }
            }
            priceMode = v["price_override_mode"]?.string == "custom" ? "custom" : "inherit"
            initialPriceMode = priceMode
            overrideKes = prices.first(where: { $0.currency == "KES" })?.regular ?? ""
            initialOverrideKes = overrideKes
        }
    }

    private var hasProductKesPrice: Bool {
        productPrices.contains { $0["currency_code"]?.string == "KES" && (Double($0["regular_price"]?.string ?? "") ?? 0) > 0 }
    }
    private var hasSale: Bool {
        VariantPriceGuidance.hasSale(variantPrices: existing?["prices"]?.array ?? [], productPrices: productPrices, inherits: initialPriceMode == "inherit")
    }
    private var overrideChanged: Bool {
        priceMode != initialPriceMode || (priceMode == "custom" && overrideKes.trimmingCharacters(in: .whitespaces) != initialOverrideKes.trimmingCharacters(in: .whitespaces))
    }
    private var invalidOverride: Bool {
        guard existing != nil, hasProductKesPrice, overrideChanged, priceMode == "custom" else { return false }
        guard let amount = Double(overrideKes.trimmingCharacters(in: .whitespaces)), amount.isFinite, amount > 0 else { return true }
        return hasSale && !clearSale
    }

    private func save() async {
        busy = true; defer { busy = false }
        error = nil
        var body: [String: JSONValue] = ["sku": .string(sku), "is_default": .bool(isDefault), "is_active": .bool(isActive), "prices": variantPricesJSON(prices, canCost: canCost)]
        if existing != nil && hasProductKesPrice && overrideChanged {
            if priceMode == "inherit" {
                body["price_override"] = .object(["mode": .string("inherit")])
            } else if let amount = jnum(overrideKes) {
                var override: [String: JSONValue] = ["mode": .string("custom"), "kes_price": amount]
                if clearSale { override["clear_sale"] = .bool(true) }
                body["price_override"] = .object(override)
            }
        }
        body["attributes"] = .object(Dictionary(uniqueKeysWithValues: attrs.filter { !$0.0.isEmpty }.map { ($0.0, JSONValue.string($0.1)) }))
        body.put("weight", jnum(weight))
        if existing == nil && autoName { body["auto_name"] = .bool(true) } else { body.put("variant_name", jstr(name)) }
        do {
            let r: APIClient.Response
            if let v = existing, let vid = v["id"]?.int { r = try await env.session.client.put("/v1/admin/products/\(productId)/variants/\(vid)", json: .object(body)) }
            else { r = try await env.session.client.post("/v1/admin/products/\(productId)/variants", json: .object(body)) }
            let waiting = (r.json?["proposals"]?.array ?? []).filter { $0["status"]?.string != "applied" }
            env.toasts.show(r.json?["message"]?.string ?? "Variant saved", tone: waiting.isEmpty ? .success : .info)
            done()
        } catch let e as APIError { error = e } catch { env.toasts.error(error) }
    }
}

/// Define attribute groups, generate every combination, price them, then
/// create each through POST /variants with auto_name (ProductVariant::composeName).
struct VariantGeneratorSheet: View {
    @Environment(AppEnvironment.self) private var env
    let productId: Int
    let productSku: String
    let productPrices: [JSONValue]
    let currencies: [String]
    let canCost: Bool
    let done: () -> Void
    @State private var groups: [(String, String)] = [("Size", ""), ("Colour", "")]
    @State private var step = 0
    @State private var combos: [Combo] = []
    @State private var busy = false
    @State private var progress = ""

    struct Combo: Identifiable { let id = UUID(); var sku: String; let attrs: [(String, String)]; var prices: [VariantPrice] }

    var body: some View {
        BHFormSheet("Generate variants", primary: step == 0 ? "Next: prices" : "Create \(combos.count) variants", busy: busy, disabled: step == 0 ? false : combos.isEmpty, action: { if step == 0 { generate() } else { await create() } }) {
            if step == 0 {
                Text("Values comma-separated. Every combination becomes a variant; SKUs are derived from the product SKU and can be edited next.").font(Theme.Font.secondary).foregroundStyle(Theme.textSecondary)
                ForEach(groups.indices, id: \.self) { i in
                    HStack {
                        TextField("Attribute", text: Binding(get: { groups[i].0 }, set: { groups[i].0 = $0 })).textFieldStyle(.roundedBorder).frame(width: 120)
                        TextField("S, M, L", text: Binding(get: { groups[i].1 }, set: { groups[i].1 = $0 })).textFieldStyle(.roundedBorder)
                        Button { groups.remove(at: i) } label: { Image(systemName: "minus.circle") }.buttonStyle(.plain).foregroundStyle(Theme.Palette.danger)
                    }
                }
                Button { groups.append(("", "")) } label: { Label("Add attribute", systemImage: "plus") }.font(Theme.Font.secondary)
            } else {
                if !progress.isEmpty { Text(progress).font(Theme.Font.caption).foregroundStyle(Theme.textSecondary) }
                ForEach($combos) { $c in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack { Text(c.attrs.map { "\($0.0): \($0.1)" }.joined(separator: " · ")).font(Theme.Font.secondary.weight(.semibold)); Spacer(); TextField("SKU", text: $c.sku).textFieldStyle(.roundedBorder).frame(width: 160) }
                        if hasProductKesPrice {
                            Text("Uses the product price in all currencies. Edit the variant after creation to set a custom price.").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                            if canCost, let i = c.prices.firstIndex(where: { $0.currency == "KES" }) {
                                FieldBox("Cost (KES)") { DecimalField("Cost", text: $c.prices[i].cost) }
                            }
                        } else {
                            ForEach($c.prices) { $p in
                                HStack { Text(p.currency).frame(width: 44, alignment: .leading); DecimalField("Regular", text: $p.regular); DecimalField("Sale", text: $p.sale); if canCost && p.currency == "KES" { DecimalField("Cost", text: $p.cost) } }.font(Theme.Font.secondary)
                            }
                        }
                    }
                    Divider()
                }
            }
        }
    }

    private func generate() {
        let cleaned = groups.map { (g: (String, String)) -> (String, [String]) in (g.0.trimmingCharacters(in: .whitespaces), g.1.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }) }.filter { !$0.0.isEmpty && !$0.1.isEmpty }
        guard !cleaned.isEmpty else { env.toasts.show("Add at least one attribute value to generate variants.", tone: .warning); return }
        var result: [[(String, String)]] = [[]]
        for (name, values) in cleaned { result = result.flatMap { prefix in values.map { prefix + [(name, $0)] } } }
        combos = result.map { attrs in
            let suffix = attrs.map { $0.1.uppercased().filter { $0.isLetter || $0.isNumber }.prefix(4) }.joined(separator: "-")
            return Combo(sku: "\(productSku)-\(suffix)", attrs: attrs, prices: currencies.map { currency in
                let p = productPrices.first { $0["currency_code"]?.string == currency }
                return VariantPrice(currency: currency, regular: p?["regular_price"]?.string ?? "", sale: p?["sale_price"].flatMap { $0.isNull ? nil : $0.string } ?? "")
            })
        }
        step = 1
    }

    private var hasProductKesPrice: Bool {
        productPrices.contains { $0["currency_code"]?.string == "KES" && (Double($0["regular_price"]?.string ?? "") ?? 0) > 0 }
    }

    private func create() async {
        busy = true; defer { busy = false }
        var made = 0
        for (i, c) in combos.enumerated() {
            progress = "Creating \(i + 1) of \(combos.count)…"
            var body: [String: JSONValue] = ["sku": .string(c.sku), "auto_name": .bool(true), "is_default": .bool(false), "is_active": .bool(true), "prices": variantPricesJSON(c.prices, canCost: canCost)]
            body["attributes"] = .object(Dictionary(uniqueKeysWithValues: c.attrs.map { ($0.0, JSONValue.string($0.1)) }))
            do { _ = try await env.session.client.post("/v1/admin/products/\(productId)/variants", json: .object(body)); made += 1 }
            catch { env.toasts.error(error); progress = "Stopped at \(c.sku): fix it and continue."; combos.removeFirst(made); return }
        }
        env.toasts.show("\(made) variant(s) created")
        done()
    }
}

// MARK: - Bill of materials (production.view_bom to read, bom.edit to write)

struct BomTab: View {
    @Environment(AppEnvironment.self) private var env
    let productId: Int
    let product: JSONValue
    @State private var list: Resource<JSONValue>?
    @State private var editing: JSONItem?
    @State private var adding = false
    @State private var feasibilityQty = "1"
    @State private var feasibility: [Int: JSONValue] = [:]
    @State private var costing: CostingMaterial?

    /// A BOM material with no cost on record, being costed on the material itself (#563).
    struct CostingMaterial: Identifiable { let id: Int; let name: String; let unit: String }

    private var canEdit: Bool { env.session.can("bom.edit") }

    var body: some View {
        SectionCard("Bill of materials") {
            if let list {
                LoadableView(list.state, retry: { list.load() }, isEmpty: { ($0["data"]?.array ?? []).isEmpty }, empty: { EmptyState("No BOM yet", message: canEdit ? "Add the first version: materials and quantities per piece." : "Procurement defines what this product is made of.", symbol: "list.bullet.rectangle", actionLabel: canEdit ? "New BOM version" : nil) { adding = true } }) { json in
                    ForEach(jrows(json["data"])) { bom in bomCard(bom) }
                }
            }
            if canEdit { Button("New BOM version") { adding = true }.font(Theme.Font.secondary) }
        }
        .task { if list == nil { load() } }
        .sheet(isPresented: $adding) { ProductBomEditSheet(productId: productId, existing: nil, variants: jrows(product["variants"])) { adding = false; load() } }
        .sheet(item: $editing) { e in ProductBomEditSheet(productId: productId, existing: e.json, variants: jrows(product["variants"])) { editing = nil; load() } }
        .sheet(item: $costing) { m in SetMaterialCostSheet(material: m) { load() } }
    }

    private func load() {
        let c = env.session.client, pid = productId
        if list == nil { list = Resource { try await c.get("/v1/admin/products/\(pid)/bom").json ?? .null } }
        list?.load()
    }

    @ViewBuilder
    private func bomCard(_ bom: JRow) -> some View {
        let bid = bom.int("id") ?? 0
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            HStack {
                Text("Version \(bom.int("version") ?? 0)").font(Theme.Font.secondary.weight(.semibold))
                if bom["is_active"]?.bool == true { StatusBadge("active", tone: .success) }
                if let v = bom["variant"], !v.isNull { Text(v["variant_name"]?.string ?? "").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary) }
                Spacer()
                Text("Total \(fmtMoney(bom["total_cost"], currency: "KES")) · \(bom.int("items_count") ?? jrows(bom["items"]).count) items").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary)
                if let note = BomCost.uncostedNote(bom.int("uncosted_count") ?? 0) { Text(note).font(Theme.Font.caption.weight(.semibold)).foregroundStyle(Theme.Palette.warning) }
            }
            if let n = bom.str("notes"), !n.isEmpty { Text(n).font(Theme.Font.caption).foregroundStyle(Theme.textSecondary) }
            DataTable(columns: [DataColumn("Material", "material_name"), DataColumn("Code", "material_code"), DataColumn("Qty", "quantity", .number(3)), DataColumn("Unit", "unit_of_measure"), DataColumn("Unit cost", "cost_per_unit", .money, fixedCurrency: "KES"), DataColumn("Line cost", "line_cost", .money, fixedCurrency: "KES"), DataColumn("Cost from", "cost_from")],
                      rows: jrows(bom["items"]).map { JRow(id: $0.id, json: flattenItem($0.json)) })
            // A material with no cost on record: the total leaves it out (#563).
            ForEach(jrows(bom["items"]).filter { !BomCost.hasCost($0.json) && env.session.canViewCost }) { item in
                let m = item.json["material"] ?? .null
                HStack {
                    Text(m["name"]?.string ?? "Material").font(Theme.Font.caption)
                    Spacer()
                    if env.session.can("inventory.adjust"), let mid = m["id"]?.int {
                        Button("No cost · set") { costing = CostingMaterial(id: mid, name: m["name"]?.string ?? "Material", unit: item.json["unit_of_measure"]?.string ?? m["unit_of_measure"]?.string ?? "unit") }
                            .font(Theme.Font.caption.weight(.semibold)).foregroundStyle(Theme.Palette.warning)
                    } else {
                        Text("No cost on record").font(Theme.Font.caption.weight(.semibold)).foregroundStyle(Theme.Palette.warning)
                            .help("Receive it on a purchase order, or ask someone who manages materials to set its cost")
                    }
                }
            }
            HStack(spacing: Theme.Space.s) {
                HStack(spacing: 4) { Text("Can we make").font(Theme.Font.caption); DecimalField("1", text: $feasibilityQty).frame(width: 60); Button("Check") { Task { await check(bid) } }.font(Theme.Font.caption) }
                if let f = feasibility[bid] {
                    Text(f["summary"]?.string ?? (f["feasible"]?.bool == true ? "Feasible" : "Short of materials")).font(Theme.Font.caption).foregroundStyle(f["feasible"]?.bool == true ? Theme.Palette.success : Theme.Palette.danger)
                }
                Spacer()
                if canEdit {
                    if bom["is_active"]?.bool != true { Button("Activate") { Task { await activate(bid) } } }
                    Button("Edit") { editing = JSONItem(json: bom.json) }
                    ConfirmButton("Delete BOM version", message: "This version is removed.", destructive: true, action: { await delete(bid) }) { Image(systemName: "trash") }
                }
            }
            .font(Theme.Font.secondary)
            if let f = feasibility[bid], let short = f["shortfalls"]?.array, !short.isEmpty {
                DataTable(columns: [DataColumn("Material", "material_name"), DataColumn("Required", "required", .number(2)), DataColumn("Available", "available", .number(2)), DataColumn("Short", "shortfall", .number(2)), DataColumn("UoM", "uom")], rows: jrows(f["shortfalls"]))
            }
        }
        .padding(Theme.Space.m).background(Theme.field, in: RoundedRectangle(cornerRadius: Theme.Radius.field))
    }

    private func flattenItem(_ j: JSONValue) -> JSONValue {
        var o = j.object ?? [:]
        o["material_name"] = j["material"]?["name"] ?? .null
        o["material_code"] = j["material"]?["code"] ?? .null
        o["cost_per_unit"] = j["material"]?["cost_per_unit"] ?? .null
        o["cost_from"] = BomCost.sourceText(j["material"]?["cost_source"]).map { .string($0) } ?? .null
        return .object(o)
    }

    private func check(_ bid: Int) async {
        if let j = try? await env.session.client.get("/v1/admin/products/\(productId)/bom/\(bid)/feasibility", query: ["quantity": feasibilityQty]).json { feasibility[bid] = j }
    }
    private func activate(_ bid: Int) async {
        do { _ = try await env.session.client.put("/v1/admin/products/\(productId)/bom/\(bid)/activate"); env.toasts.show("BOM activated"); load() } catch { env.toasts.error(error) }
    }
    private func delete(_ bid: Int) async {
        do { _ = try await env.session.client.delete("/v1/admin/products/\(productId)/bom/\(bid)"); env.toasts.show("BOM deleted"); load() } catch { env.toasts.error(error) }
    }
}

struct ProductBomEditSheet: View {
    @Environment(AppEnvironment.self) private var env
    let productId: Int
    let existing: JSONValue?
    let variants: [JRow]
    let done: () -> Void
    @State private var notes = ""
    @State private var variantId: Int? = nil
    @State private var items: [Item] = []
    @State private var search = ""
    @State private var results: [JRow] = []
    @State private var error: APIError?
    @State private var busy = false

    struct Item: Identifiable { let id = UUID(); let materialId: Int; let name: String; var quantity: String; var uom: String; var notes: String }

    var body: some View {
        BHFormSheet(existing == nil ? "New BOM version" : "Edit BOM version \(existing?["version"]?.int ?? 0)", primary: "Save", busy: busy, disabled: items.isEmpty || items.contains { decimal($0.quantity) == nil }, action: save) {
            if existing == nil && !variants.isEmpty {
                FieldBox("For a variant (optional)") { Picker("", selection: $variantId) { Text("Whole product").tag(Int?.none); ForEach(variants) { v in if let id = v.int("id") { Text(v.str("variant_name") ?? "").tag(Int?.some(id)) } } }.labelsHidden() }
            }
            FieldBox("Notes") { TextField("", text: $notes).textFieldStyle(.roundedBorder) }
            Text("Materials per piece").font(Theme.Font.secondary.weight(.semibold))
            ForEach($items) { $it in
                HStack { Text(it.name).font(Theme.Font.secondary).frame(minWidth: 140, alignment: .leading); DecimalField("Qty", text: $it.quantity).frame(width: 80); TextField("UoM", text: $it.uom).textFieldStyle(.roundedBorder).frame(width: 70); TextField("Note", text: $it.notes).textFieldStyle(.roundedBorder); Button { items.removeAll { $0.id == it.id } } label: { Image(systemName: "minus.circle") }.buttonStyle(.plain).foregroundStyle(Theme.Palette.danger) }
            }
            FieldBox("Add a material (search raw materials)") { TextField("Name or code", text: $search).textFieldStyle(.roundedBorder) }
            ForEach(results) { m in
                Button { add(m) } label: { HStack { Text(m.str("name") ?? ""); Text(m.str("code") ?? "").font(Theme.Font.caption).foregroundStyle(Theme.textSecondary); Spacer(); Text(m.str("unit_of_measure") ?? "").font(Theme.Font.caption) } }.buttonStyle(.plain).font(Theme.Font.secondary)
            }
            if let e = error { Text(e.firstFieldError ?? e.message).font(Theme.Font.secondary).foregroundStyle(Theme.Palette.danger) }
        }
        .onAppear {
            guard let b = existing else { return }
            notes = b["notes"]?.string ?? ""
            items = (b["items"]?.array ?? []).compactMap { i in
                guard let mid = i["material_id"]?.int else { return nil }
                return Item(materialId: mid, name: i["material"]?["name"]?.string ?? "Material \(mid)", quantity: i["quantity"]?.string ?? "", uom: i["unit_of_measure"]?.string ?? "", notes: i["notes"]?.string ?? "")
            }
        }
        .onChange(of: search) { _, q in Task { await find(q) } }
    }

    private func add(_ m: JRow) {
        guard let id = m.int("id") else { return }
        items.append(Item(materialId: id, name: m.str("name") ?? "Material", quantity: "1", uom: m.str("unit_of_measure") ?? "", notes: ""))
        search = ""; results = []
    }

    private func find(_ q: String) async {
        guard q.count >= 2 else { results = []; return }
        if let r = try? await env.session.client.get("/v1/admin/inventory/materials", query: ["search": q, "per_page": "30"], background: true) { results = jrows(r.json?["data"]) }
    }

    private func save() async {
        busy = true; defer { busy = false }
        error = nil
        var body: [String: JSONValue] = ["items": .array(items.map { .object(["material_id": .number(Double($0.materialId)), "quantity": jnum($0.quantity) ?? .number(0), "unit_of_measure": .string($0.uom), "notes": jstr($0.notes) ?? .null]) })]
        body.put("notes", jstr(notes))
        do {
            if let b = existing, let bid = b["id"]?.int { _ = try await env.session.client.put("/v1/admin/products/\(productId)/bom/\(bid)", json: .object(body)) }
            else { body.put("product_variant_id", variantId.map { .number(Double($0)) }); _ = try await env.session.client.post("/v1/admin/products/\(productId)/bom", json: .object(body)) }
            env.toasts.show("BOM saved"); done()
        } catch let e as APIError { error = e } catch { env.toasts.error(error) }
    }
}

/// "No cost · set" (#563): the cost is set on the material itself
/// (PUT inventory/materials/{id} {unit_cost}) — the one cost BOM costing,
/// stock value and production reports read; never a second price in the BOM.
/// A change past the threshold comes back as a proposal for approval.
struct SetMaterialCostSheet: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(\.dismiss) private var dismiss
    let material: BomTab.CostingMaterial
    let onSaved: () -> Void
    @State private var value = ""
    @State private var error: APIError?

    var body: some View {
        ModuleFormSheet("Cost of \(material.name)", canSubmit: BomCost.validCost(value) != nil, error: error, submit: submit) {
            ModuleField("KES per \(material.unit)", error: error?.errors["unit_cost"]?.first) { DecimalField("per \(material.unit)", text: $value) }
            Text("Saved on the material, so every BOM using it picks it up. Receiving it on a purchase order later replaces it with what was actually paid.").font(Theme.Font.caption).foregroundStyle(Theme.textTertiary)
        }
    }

    private func submit() async {
        guard let cost = BomCost.validCost(value) else { return }
        do {
            let r = try await env.session.client.put("/v1/admin/inventory/materials/\(material.id)", json: .object(["unit_cost": .number(cost)]))
            let proposal = r.json?["proposal"]
            if let p = proposal, !p.isNull, p["status"]?.string != "applied" {
                env.toasts.show(r.json?["message"]?.string ?? "The cost change waits for approval", tone: .warning)
            } else {
                env.toasts.show("\(material.name): KES \(BomCost.validCost(value).map { String(format: "%.2f", $0) } ?? value) per \(material.unit) saved on the material.")
            }
            onSaved(); dismiss()
        } catch let e as APIError { error = e } catch { self.error = APIError.transport(error.localizedDescription) }
    }
}
