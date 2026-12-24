import KeepboxCore
import SwiftUI

/// Square tiles, or a mosaic that keeps each photo's shape (justified rows).
enum GridStyle: String, CaseIterable {
    case square, mosaic
}

/// How big the grid's photos are: a few steps, changed by pinching (as in
/// Apple's Photos) or from the layout menu. Kept per device.
enum TileSize {
    /// The smallest a square tile may be, in points; the grid fills the width from there.
    static let steps: [CGFloat] = [56, 80, 110, 150, 200, 260]
    /// Three across on a phone, about five on an iPad.
    static var defaultStep: Int { UIDevice.current.userInterfaceIdiom == .pad ? 4 : 2 }
    /// -1 until chosen.
    static let storageKey = "photos.tileStep"

    static func step(_ stored: Int) -> Int {
        steps.indices.contains(stored) ? stored : defaultStep
    }
}

/// The photo grid used by the library, favorites, people and albums:
/// sections with pinned headers, selection marks, and the long-press menu
/// with a preview card of the photo above it.
struct PhotoGrid: View {
    let sections: [(title: String?, assets: [MediaAsset])]
    let selecting: Bool
    let selection: Set<UUID>
    let actions: MediaActions
    let tap: (MediaAsset) -> Void
    /// "Select" in the menu: start selecting with this one.
    let select: (MediaAsset) -> Void
    var removeFromAlbum: ((MediaAsset) -> Void)?
    var makeCover: ((MediaAsset) -> Void)?
    var place: GridPlace = .normal
    var reachedEnd: () -> Void = {}
    @Environment(PhotosSession.self) private var session
    @AppStorage("photos.grid") private var style: GridStyle = .square
    @AppStorage(TileSize.storageKey) private var storedStep = -1
    @Environment(\.displayScale) private var displayScale
    @State private var width: CGFloat = 0
    /// Where tiles are, to keep the photo under the fingers in view after a pinch.
    @State private var frames = TileFrames()
    /// The pinch's scale when the size last stepped.
    @State private var pinchBase: CGFloat = 1
    @State private var pinchAnchor: UUID?

    private var step: Int { TileSize.step(storedStep) }
    private var side: CGFloat { TileSize.steps[step] }
    private var mosaicHeight: CGFloat { (side * 1.3).rounded() }
    /// Big tiles outgrow the 512-pixel thumbnails: they use the larger preview.
    private var sharp: Bool { side * displayScale > 600 }

    var body: some View {
        ScrollViewReader { proxy in
            grid
                .coordinateSpace(.named(TileFrames.space))
                .gesture(GridPinch(
                    changed: { scale, location in pinched(scale, at: location, proxy: proxy) },
                    ended: {
                        pinchBase = 1
                        pinchAnchor = nil
                    }
                ))
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private func pinched(_ scale: CGFloat, at location: CGPoint, proxy: ScrollViewProxy) {
        if pinchAnchor == nil { pinchAnchor = frames.asset(at: location) ?? frames.any }
        let relative = scale / pinchBase
        // Apart: bigger photos. Together: more of them. One step per ~25%.
        let next = relative > 1.25 ? step + 1 : relative < 0.8 ? step - 1 : step
        guard next != step, TileSize.steps.indices.contains(next) else { return }
        pinchBase = scale
        resize(to: next, proxy: proxy)
    }

    private func resize(to next: Int, proxy: ScrollViewProxy) {
        withAnimation(.snappy(duration: 0.25)) { storedStep = next }
        UISelectionFeedbackGenerator().selectionChanged()
        guard let anchor = pinchAnchor else { return }
        // In a mosaic the rows (not the photos) are what the list knows.
        let target = style == .mosaic ? mosaicRow(containing: anchor) ?? anchor : anchor
        DispatchQueue.main.async { proxy.scrollTo(target, anchor: .center) }
    }

    private func mosaicRow(containing id: UUID) -> UUID? {
        let height = (TileSize.steps[step] * 1.3).rounded()
        for section in sections where section.assets.contains(where: { $0.id == id }) {
            return Mosaic.rows(section.assets, width: width, target: height)
                .first { $0.items.contains { $0.asset.id == id } }?.id
        }
        return nil
    }

    private var grid: some View {
        LazyVStack(alignment: .leading, spacing: 2, pinnedViews: [.sectionHeaders]) {
            ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
                Section {
                    switch style {
                    case .square: squares(section.assets)
                    case .mosaic: mosaic(section.assets)
                    }
                } header: {
                    if let title = section.title {
                        Text(title)
                            .font(.headline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(.bar)
                    }
                }
            }
        }
    }

    private func squares(_ assets: [MediaAsset]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: side), spacing: 2)], spacing: 2) {
            ForEach(assets) { tile($0) }
        }
    }

    @ViewBuilder private func mosaic(_ assets: [MediaAsset]) -> some View {
        ForEach(Mosaic.rows(assets, width: width, target: mosaicHeight)) { row in
            HStack(spacing: 2) {
                ForEach(row.items, id: \.asset.id) { item in
                    tile(item.asset, size: CGSize(width: item.width, height: row.height))
                }
            }
        }
    }

    private func tile(_ asset: MediaAsset, size: CGSize? = nil) -> some View {
        AssetTile(asset: asset, selected: selecting ? selection.contains(asset.id) : nil, size: size, sharp: sharp)
            .id(asset.id)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(TileFrames.space)) } action: { frames.set(asset.id, $0) }
            .onDisappear { frames.remove(asset.id) }
            .onTapGesture { tap(asset) }
            .modifier(AssetContextMenu(
                asset: asset, enabled: !selecting, actions: actions, client: session.client,
                open: { tap(asset) },
                select: { select(asset) },
                removeFromAlbum: removeFromAlbum.map { remove in { remove(asset) } },
                makeCover: makeCover.map { make in { make(asset) } },
                place: place
            ))
            .onAppear { if asset.id == sections.last?.assets.last?.id { reachedEnd() } }
    }
}

/// A pinch that works alongside scrolling (SwiftUI's own loses to the scroll view).
private struct GridPinch: UIGestureRecognizerRepresentable {
    let changed: (CGFloat, CGPoint) -> Void
    let ended: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPinchGestureRecognizer {
        let pinch = UIPinchGestureRecognizer()
        pinch.delegate = context.coordinator
        return pinch
    }

    func handleUIGestureRecognizerAction(_ pinch: UIPinchGestureRecognizer, context: Context) {
        switch pinch.state {
        case .began, .changed:
            changed(pinch.scale, context.converter.location(in: .named(TileFrames.space)))
        case .ended, .cancelled, .failed:
            ended()
        default:
            break
        }
    }
}

/// Tiles on screen and where they are. A plain object, so updating it
/// doesn't redraw the grid.
@MainActor
final class TileFrames {
    static let space = "photoGrid"
    private var frames: [UUID: CGRect] = [:]

    func set(_ id: UUID, _ frame: CGRect) { frames[id] = frame }
    func remove(_ id: UUID) { frames[id] = nil }
    func asset(at point: CGPoint) -> UUID? { frames.first { $0.value.contains(point) }?.key }
    var any: UUID? { frames.min { $0.value.minY < $1.value.minY }?.key }
}

/// Justified rows: each row as tall as fits the width, around a target height.
enum Mosaic {
    struct Row: Identifiable {
        let id: UUID
        let items: [(asset: MediaAsset, width: CGFloat)]
        let height: CGFloat
    }

    static func rows(_ assets: [MediaAsset], width: CGFloat, target: CGFloat = 120, spacing: CGFloat = 2) -> [Row] {
        guard width > 0 else { return [] }
        var rows: [Row] = []
        var current: [(MediaAsset, CGFloat)] = []
        var sum: CGFloat = 0
        func close(height: CGFloat, fill: Bool = true) {
            guard let first = current.first else { return }
            let h = height.rounded(.down)
            var items = current.map { ($0.0, ($0.1 * h).rounded(.down)) }
            if fill, let last = items.indices.last {
                // Whole points; the last photo takes what rounding left, so the row ends at the edge.
                let used = items.dropLast().reduce(0) { $0 + $1.1 } + spacing * CGFloat(items.count - 1)
                items[last].1 = max(1, width - used)
            }
            rows.append(Row(id: first.0.id, items: items, height: h))
            current = []
            sum = 0
        }
        for asset in assets {
            // Very wide or tall photos are kept in bounds so rows stay usable.
            let ratio = CGFloat(min(max(asset.aspectRatio ?? 1, 0.5), 3))
            current.append((asset, ratio))
            sum += ratio
            let gaps = spacing * CGFloat(current.count - 1)
            if sum * target + gaps >= width {
                close(height: (width - gaps) / sum)
            }
        }
        // The last row keeps the target height instead of stretching.
        let gaps = spacing * CGFloat(max(current.count - 1, 0))
        let natural = (width - gaps) / max(sum, 0.01)
        close(height: min(target, natural), fill: natural <= target)
        return rows
    }
}

/// The long-press menu, with the photo as a card above it.
private struct AssetContextMenu: ViewModifier {
    let asset: MediaAsset
    let enabled: Bool
    let actions: MediaActions
    /// Handed down: the preview is hosted apart from the app's views, without their environment.
    let client: KeepboxClient
    let open: () -> Void
    let select: () -> Void
    let removeFromAlbum: (() -> Void)?
    let makeCover: (() -> Void)?
    let place: GridPlace

    func body(content: Content) -> some View {
        if enabled {
            content.contextMenu {
                AssetMenu(asset: asset, actions: actions, place: place, open: open, select: select, removeFromAlbum: removeFromAlbum, makeCover: makeCover)
            } preview: {
                AssetPreviewCard(asset: asset, client: client)
            }
        } else {
            content
        }
    }
}

/// A photo at its own shape, for the long-press preview. It must not read
/// the app's environment (the preview is hosted separately).
private struct AssetPreviewCard: View {
    let asset: MediaAsset
    let client: KeepboxClient
    @State private var image: UIImage?

    init(asset: MediaAsset, client: KeepboxClient) {
        self.asset = asset
        self.client = client
        // Show what's already cached right away (the card is measured immediately).
        _image = State(initialValue: MainActor.assumeIsolated {
            MediaImages.shared.cached(asset, .preview) ?? MediaImages.shared.cached(asset, .thumb)
        })
    }

    var body: some View {
        let ratio = asset.aspectRatio ?? 1
        let side: CGFloat = 340
        let size = ratio >= 1 ? CGSize(width: side, height: side / ratio) : CGSize(width: side * ratio, height: side)
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Color(.secondarySystemFill)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipped()
        .overlay(alignment: .bottomLeading) {
            if asset.kind == .video { Image(systemName: "play.fill").foregroundStyle(.white).shadow(radius: 3).padding(8) }
        }
        .task {
            if let better = await MediaImages.shared.image(asset, .preview, client: client) { image = better }
        }
    }
}

/// Bigger or smaller photos, for the grids' menus (pinching does the same).
struct TileSizeButtons: View {
    @AppStorage(TileSize.storageKey) private var storedStep = -1

    var body: some View {
        let step = TileSize.step(storedStep)
        ControlGroup {
            Button("Smaller", systemImage: "minus.magnifyingglass") { withAnimation { storedStep = step - 1 } }
                .disabled(step == 0)
            Button("Larger", systemImage: "plus.magnifyingglass") { withAnimation { storedStep = step + 1 } }
                .disabled(step == TileSize.steps.count - 1)
        } label: {
            Text("Photo Size")
        }
    }
}

/// Square or mosaic (in each grid's toolbar).
struct GridStylePicker: View {
    @AppStorage("photos.grid") private var style: GridStyle = .square

    var body: some View {
        Menu {
            Picker("Layout", selection: $style) {
                Label("Square", systemImage: "square.grid.3x3").tag(GridStyle.square)
                Label("Mosaic", systemImage: "rectangle.3.group").tag(GridStyle.mosaic)
            }
        } label: {
            Image(systemName: style == .square ? "square.grid.3x3" : "rectangle.3.group")
                .accessibilityLabel("Layout")
        }
        .accessibilityIdentifier("gridLayout")
    }
}
