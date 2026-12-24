import AVKit
import KeepboxCore
import SwiftUI

/// Full screen, one at a time; swipe between them.
struct ViewerView: View {
    let assets: [MediaAsset]
    let start: UUID
    let changed: (MediaAsset) -> Void
    let removed: (UUID) -> Void
    @Environment(PhotosSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var current: UUID?
    @State private var list: [MediaAsset] = []
    @State private var chrome = true
    @State private var info: MediaAssetDetail?
    @State private var sharing: URL?
    @State private var confirmDelete = false
    @State private var busy = false
    @State private var error: String?
    @State private var zoomed = false
    /// How far a photo has been pulled down to close (as ocis-gallery does it).
    @State private var pull: CGFloat = 0
    @State private var faces: [Face] = []
    @State private var faceSettings: FaceSettings?
    @State private var actions = MediaActions()

    private var asset: MediaAsset? { list.first { $0.id == current } }

    private static let dismissDistance: CGFloat = 140
    /// 0 → 1 over twice the closing distance: the photo shrinks and the black
    /// thins out, showing what letting go will do before you commit to it.
    private var pullProgress: CGFloat { min(1, max(0, pull / (Self.dismissDistance * 2))) }

    private var dismissPull: DismissPull {
        DismissPull(
            changed: { pull = max(0, $0) },
            ended: { distance, predicted in
                // Far enough, or flicked: close (the cover slides down from here).
                if max(distance, predicted) > Self.dismissDistance { dismiss() }
                else { withAnimation(.snappy) { pull = 0 } }
            }
        )
    }

    /// The photos side by side, following a pull-down (shrinking, the black thinning).
    private var pager: some View {
        ScrollView(.horizontal) {
            LazyHStack(spacing: 0) {
                ForEach(list) { item in
                    AssetPage(asset: item, isCurrent: item.id == current, chrome: chrome, pull: dismissPull, zoomed: $zoomed)
                        .containerRelativeFrame([.horizontal, .vertical])
                        .id(item.id)
                }
            }
            .scrollTargetLayout()
        }
        .scrollTargetBehavior(.paging)
        // Zoomed in, a swipe pans the photo instead of turning the page.
        .scrollDisabled(zoomed)
        .scrollPosition(id: $current)
        .scrollIndicators(.hidden)
        .ignoresSafeArea()
        .offset(y: pull)
        .scaleEffect(1 - pullProgress * 0.15)
        .background(Color.black.opacity(1 - pullProgress * 0.6))
    }

    var body: some View {
        NavigationStack {
            pager
            .onTapGesture { withAnimation { chrome.toggle() } }
            .toolbar(chrome ? .visible : .hidden, for: .navigationBar, .bottomBar)
            .toolbarBackground(.hidden, for: .navigationBar)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
                if asset?.kind == .video {
                    ToolbarItem(placement: .primaryAction) {
                        AirPlayButton().frame(width: 32, height: 32)
                    }
                }
                ToolbarItem(placement: .principal) {
                    if let asset {
                        VStack(spacing: 0) {
                            Text((asset.takenAt ?? asset.sortAt).formatted(date: .abbreviated, time: .omitted)).font(.subheadline.bold())
                            Text((asset.takenAt ?? asset.sortAt).formatted(date: .omitted, time: .shortened)).font(.caption)
                        }
                        .foregroundStyle(.white)
                    }
                }
                ToolbarItemGroup(placement: .bottomBar) {
                    Button("Send a Copy", systemImage: "square.and.arrow.up") { sendCopy() }.disabled(busy)
                    Spacer()
                    Button(asset?.favorite == true ? "Unfavorite" : "Favorite",
                           systemImage: asset?.favorite == true ? "heart.fill" : "heart") { toggleFavorite() }
                        .accessibilityIdentifier("favorite")
                    Spacer()
                    Button("Comments", systemImage: "bubble.left") { actions.commenting = asset }
                    Spacer()
                    Button("Info", systemImage: "info.circle") { showInfo() }
                    Spacer()
                    Menu {
                        Button("Add to Album…", systemImage: "rectangle.stack.badge.plus") {
                            if let asset { actions.addingToAlbum = [asset] }
                        }
                        Button(asset?.archived == true ? "Unarchive" : "Archive", systemImage: "archivebox") { toggleArchive() }
                        Button("Delete", systemImage: "trash", role: .destructive) { confirmDelete = true }
                    } label: {
                        Image(systemName: "ellipsis.circle").accessibilityLabel("More")
                    }
                }
            }
            .overlay { if busy { ProgressView().tint(.white) } }
            .mediaActionSheets(actions)
            .confirmationDialog("Delete this \(asset?.kind == .video ? "video" : "photo")?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive) { delete() }
            } message: {
                Text("It moves to the library’s trash on your server, where it can be restored.")
            }
            .sheet(item: Binding(get: { info.map(InfoItem.init) }, set: { if $0 == nil { info = nil } })) { item in
                if let asset {
                    // A person or album opens on its own tab, closing the viewer.
                    InfoSheet(asset: asset, detail: item.detail, faces: faces, faceSettings: faceSettings,
                              openPerson: { session.open($0); dismiss() },
                              openAlbum: { session.open($0); dismiss() })
                }
            }
            .sheet(item: Binding(get: { sharing.map(SharedFile.init) }, set: { if $0 == nil { sharing = nil } })) { file in
                ActivitySheet(url: file.url).presentationDetents([.medium, .large])
            }
            .alert("Something went wrong", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(error ?? "") }
        }
        .onAppear {
            list = assets
            current = start
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        Task {
            defer { busy = false }
            do { try await work() } catch { self.error = session.message(for: error) }
        }
    }

    private func toggleFavorite() {
        guard var asset else { return }
        asset.favorite.toggle()
        let updated = asset
        run {
            try await session.client.setFavorite(updated.id, updated.favorite)
            if let index = list.firstIndex(where: { $0.id == updated.id }) { list[index] = updated }
            changed(updated)
        }
    }

    /// Archived photos leave the timeline (they stay in the library).
    private func toggleArchive() {
        guard var asset, let index = list.firstIndex(where: { $0.id == asset.id }) else { return }
        asset.archived.toggle()
        let updated = asset
        run {
            try await session.client.updateAsset(updated.id, archived: updated.archived)
            removed(updated.id)
            list.remove(at: index)
            if list.isEmpty { dismiss() } else { current = list[min(index, list.count - 1)].id }
        }
    }

    private func showInfo() {
        guard let asset else { return }
        run {
            faceSettings = try? await session.client.faceSettings(asset.spaceId)
            faces = faceSettings?.enabled == true ? ((try? await session.client.faces(in: asset.id)) ?? []) : []
            info = try await session.client.mediaAsset(asset.id).detail
        }
    }

    private func sendCopy() {
        guard let asset else { return }
        run { sharing = try await session.client.downloadOriginal(asset) }
    }

    private func delete() {
        guard let asset, let index = list.firstIndex(where: { $0.id == asset.id }) else { return }
        run {
            try await session.client.trashMedia([asset.id])
            removed(asset.id)
            list.remove(at: index)
            if list.isEmpty { dismiss() } else { current = list[min(index, list.count - 1)].id }
        }
    }
}

/// One photo (zoomable) or video. Drag a photo (not zoomed in) down to close the viewer.
///
/// A photo shows its thumbnail at once, then the 2048 px preview, then (for the
/// photo on screen) the full-resolution original, with a small pie filling in
/// while it downloads. On cellular or in Low Data Mode the original waits until
/// you zoom in.
private struct AssetPage: View {
    let asset: MediaAsset
    let isCurrent: Bool
    /// The viewer's bars are showing (a video's controls come and go with them).
    let chrome: Bool
    let pull: DismissPull
    @Binding var zoomed: Bool
    @Environment(PhotosSession.self) private var session
    @State private var image: UIImage?
    @State private var quality = Quality.none
    @State private var progress: Double?
    @State private var stream: StreamPlayer?

    enum Quality: Int, Comparable {
        case none, thumb, preview, original
        static func < (a: Quality, b: Quality) -> Bool { a.rawValue < b.rawValue }
    }

    /// Shows a sharper image; never a blurrier one that arrived late.
    private func show(_ new: UIImage?, _ level: Quality) {
        guard let new, level > quality else { return }
        image = new
        quality = level
    }

    /// When to fetch the original: this page is on screen, it has more detail than the
    /// preview, and the connection is cheap (or you zoomed in, or it's already here).
    private var originalWanted: UUID? {
        guard isCurrent, OriginalImages.worthLoading(asset) else { return nil }
        let ready = !NetworkCost.shared.expensive || zoomed || OriginalImages.shared.isDownloaded(asset)
        return ready ? asset.id : nil
    }

    var body: some View {
        ZStack {
            if let stream {
                ZStack {
                    if stream.external { PlayingOnTV() } else { PlayerSurface(player: stream.player) }
                    if chrome {
                        StreamControls(model: stream, bottomInset: 92)
                            .transition(.opacity)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("videoPlayer")
            } else if let image {
                ZoomableImage(image: image, detail: quality == .original ? "original" : "preview", pull: pull) { zoomed = $0 }
                    .accessibilityLabel(asset.title ?? asset.originalName ?? "Photo")
            } else {
                ProgressView().tint(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(.rect)
                    .gesture(
                        DragGesture(minimumDistance: 20)
                            .onChanged { v in
                                if v.translation.height > abs(v.translation.width) { pull.changed(v.translation.height) }
                            }
                            .onEnded { v in pull.ended(v.translation.height, v.predictedEndTranslation.height) }
                    )
            }
            if asset.kind == .video && stream == nil && image != nil {
                Button { play() } label: {
                    Image(systemName: "play.circle.fill").font(.system(size: 64)).foregroundStyle(.white.opacity(0.9))
                }
                .accessibilityLabel("Play")
            }
        }
        .overlay(alignment: .bottomLeading) {
            if let progress, quality < .original {
                DownloadPie(fraction: progress)
                    .padding(.leading, 16)
                    .padding(.bottom, 104)
                    .transition(.opacity)
            }
        }
        .task(id: asset.id) {
            show(MediaImages.shared.cached(asset, .thumb), .thumb)
            show(MediaImages.shared.cached(asset, .preview), .preview)
            if quality < .preview {
                show(await MediaImages.shared.image(asset, .thumb, client: session.client), .thumb)
            }
            show(await MediaImages.shared.image(asset, .preview, client: session.client), .preview)
        }
        .task(id: originalWanted) {
            guard originalWanted != nil, quality < .original else { return }
            let original = await OriginalImages.shared.load(asset, client: session.client) { fraction in
                if fraction < 1 { progress = fraction }
            }
            withAnimation(.easeOut(duration: 0.2)) {
                show(original, .original)
                progress = nil
            }
        }
        // Videos play as soon as they're on screen, streamed (as Apple Photos does);
        // swiping away stops them.
        .task(id: isCurrent) {
            guard asset.kind == .video else { return }
            if isCurrent { if stream == nil { play() } else { stream?.player.play() } }
            else { stream?.player.pause() }
        }
        .onDisappear {
            stream?.stop()
            stream = nil
            zoomed = false
        }
    }

    /// Streams the 1080p rendition when there is one (made for heavy or unplayable
    /// originals), else the original, with range requests: playback starts once
    /// the first seconds arrive. A signed link lets AirPlay play it on a TV.
    private func play() {
        let model = StreamPlayer()
        stream = model
        let client = session.client
        let asset = asset
        let fallback = asset.renditions.video != nil ? client.renditionURL(asset, .video) : client.originalURL(asset)
        Task {
            await model.start(link: { try await client.playbackLink(asset) }, fallback: fallback,
                              headers: client.authorizationHeader)
        }
    }

}

private struct InfoItem: Identifiable {
    let detail: MediaAssetDetail
    var id: Int { detail.hashValue }
}

private struct SharedFile: Identifiable {
    let url: URL
    var id: URL { url }
}

private struct InfoSheet: View {
    let asset: MediaAsset
    let detail: MediaAssetDetail
    @State var faces: [Face]
    let faceSettings: FaceSettings?
    /// Goes to a person's page (closing the viewer).
    let openPerson: (PersonRoute) -> Void
    /// Goes to an album (closing the viewer).
    let openAlbum: (Album) -> Void
    @Environment(PhotosSession.self) private var session
    @State private var naming: Face?
    @State private var error: String?
    @State private var title = ""
    @State private var about = ""
    @State private var rating = 0
    @State private var tagText = ""
    @State private var tags: [MediaAssetDetail.Tag] = []
    @State private var saved = true

    var body: some View {
        NavigationStack {
            List {
                Section {
                    LabeledContent("Taken", value: (asset.takenAt ?? asset.sortAt).formatted(date: .long, time: .shortened))
                    if let name = asset.originalName { LabeledContent("File", value: name) }
                    if let w = asset.width, let h = asset.height {
                        LabeledContent("Size", value: "\(w) × \(h)" + (detail.sizeBytes.map { " · \($0.formatted(.byteCount(style: .file)))" } ?? ""))
                    }
                    if let camera = detail.camera, camera.make != nil || camera.model != nil {
                        LabeledContent("Camera", value: [camera.make, camera.model].compactMap(\.self).joined(separator: " "))
                        let settings = [
                            camera.fNumber.map { "ƒ/\($0.formatted(.number.precision(.fractionLength(0...1))))" },
                            camera.exposureTime.map { "\($0) s" },
                            camera.iso.map { "ISO \($0)" },
                            camera.focalLength.map { "\(Int($0)) mm" },
                        ].compactMap(\.self)
                        if !settings.isEmpty { LabeledContent("Settings", value: settings.joined(separator: " · ")) }
                        if let lens = camera.lens { LabeledContent("Lens", value: lens) }
                    }
                    if let place = detail.location, place.city != nil || place.country != nil {
                        LabeledContent("Place", value: [place.city, place.country].compactMap(\.self).joined(separator: ", "))
                    }
                    if !detail.canEdit, let description = detail.description, !description.isEmpty { Text(description) }
                }

                Section("People") {
                    if faceSettings?.allowed == false {
                        Text("Face recognition isn’t turned on for this server.").foregroundStyle(.secondary)
                    } else if faceSettings?.enabled != true {
                        Text("Face recognition is off for this library. Turn it on in People.").foregroundStyle(.secondary)
                    } else if faces.isEmpty {
                        Text("No faces found in this photo (or it hasn’t been scanned yet).").foregroundStyle(.secondary)
                    } else {
                        ForEach(faces) { face in
                            if let personId = face.personId {
                                // Like Photos: tap the person for their photos, or to fix who it is.
                                Menu {
                                    Button(face.personName.map { "Show \($0)’s Photos" } ?? "Show This Person’s Photos",
                                           systemImage: "person.crop.square") { show(personId) }
                                    Button(face.personName == nil ? "Name…" : "Someone Else…",
                                           systemImage: "person.crop.circle.badge.questionmark") { naming = face }
                                    Button(face.personName.map { "Not \($0)" } ?? "Not This Person",
                                           systemImage: "person.crop.circle.badge.xmark", role: .destructive) {
                                        notThem(face, personId)
                                    }
                                } label: {
                                    faceRow(face) {
                                        Image(systemName: "chevron.up.chevron.down").font(.footnote).foregroundStyle(.tertiary)
                                    }
                                }
                                .tint(.primary)
                                .accessibilityIdentifier("face-\(face.personName ?? "unnamed")")
                            } else {
                                faceRow(face) {
                                    Button("Name…") { naming = face }.buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                }
                if detail.canEdit {
                    Section("Details") {
                        TextField("Title", text: $title).onChange(of: title) { saved = false }
                        TextField("Description", text: $about, axis: .vertical).lineLimit(1...4).onChange(of: about) { saved = false }
                        HStack {
                            Text("Rating")
                            Spacer()
                            ForEach(1...5, id: \.self) { star in
                                Button { rating = rating == star ? 0 : star; saved = false } label: {
                                    Image(systemName: star <= rating ? "star.fill" : "star").foregroundStyle(star <= rating ? Color.yellow : .secondary)
                                }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("\(star) star\(star == 1 ? "" : "s")")
                            }
                        }
                        TextField("Tags, separated by commas", text: $tagText)
                            .textInputAutocapitalization(.never)
                            .onChange(of: tagText) { saved = false }
                    }
                }
                if !tags.isEmpty {
                    Section("Tags") {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack {
                                ForEach(tags) { tag in
                                    NavigationLink { TimelineView(title: "#\(tag.name)", filter: .tag(tag.id)) } label: {
                                        Text("#\(tag.name)").padding(.horizontal, 10).padding(.vertical, 5).background(.fill.tertiary, in: .capsule)
                                    }
                                }
                            }
                        }
                    }
                }
                if let albums = detail.albums, !albums.isEmpty {
                    Section("In Albums") {
                        ForEach(albums) { album in
                            Button { show(album) } label: {
                                HStack {
                                    Label(album.title, systemImage: "rectangle.stack")
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .contentShape(.rect)
                            }
                            .tint(.primary)
                            .accessibilityIdentifier("album-\(album.title)")
                        }
                    }
                }

                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle(asset.title ?? "Info")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if detail.canEdit {
                    ToolbarItem(placement: .confirmationAction) { Button("Save") { saveDetails() }.disabled(saved) }
                }
            }
            .onAppear {
                title = asset.title ?? ""
                about = detail.description ?? ""
                rating = asset.rating
                tags = detail.tags ?? []
                tagText = tags.map(\.name).joined(separator: ", ")
                saved = true
            }
            .sheet(item: $naming) { face in
                WhoIsThisSheet(source: .face(face), spaceId: asset.spaceId) {
                    Task { faces = (try? await session.client.faces(in: asset.id)) ?? faces }
                }
                .presentationDetents([.medium, .large])
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func faceRow(_ face: Face, @ViewBuilder trailing: () -> some View) -> some View {
        HStack(spacing: 12) {
            FaceCrop(face: face.id).frame(width: 44, height: 44)
            Text(face.personName ?? "Unnamed").foregroundStyle(face.personName == nil ? .secondary : .primary)
            Spacer()
            trailing()
        }
        .contentShape(.rect)
    }

    /// Opens the person's page under People.
    private func show(_ personId: UUID) {
        Task {
            do {
                let people = try await session.client.people(in: asset.spaceId)
                guard let person = people.first(where: { $0.id == personId }) else {
                    error = "That person is hidden or no longer exists."
                    return
                }
                openPerson(PersonRoute(person: person, others: people.filter { $0.id != personId }))
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    /// Opens the album under Albums.
    private func show(_ ref: MediaAssetDetail.AlbumRef) {
        Task {
            do {
                guard let album = try await session.client.albums().first(where: { $0.id == ref.id }) else {
                    error = "That album no longer exists."
                    return
                }
                openAlbum(album)
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    /// Takes the face out of the person it was grouped with.
    private func notThem(_ face: Face, _ personId: UUID) {
        Task {
            do {
                try await session.client.notThisPerson(face: face.id, person: personId)
                faces = (try? await session.client.faces(in: asset.id)) ?? faces
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    private func saveDetails() {
        let names = tagText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let newTitle = title.trimmingCharacters(in: .whitespaces)
        let newAbout = about.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                try await session.client.updateAsset(
                    asset.id, title: .some(newTitle.isEmpty ? nil : newTitle), description: .some(newAbout.isEmpty ? nil : newAbout), rating: rating
                )
                try await session.client.setTags(asset.id, names)
                tags = (try? await session.client.mediaAsset(asset.id).detail.tags) ?? tags
                saved = true
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}

/// A round crop of one face.
struct FaceCrop: View {
    let face: UUID
    @Environment(PhotosSession.self) private var session
    @State private var image: UIImage?

    var body: some View {
        Circle()
            .fill(.fill.tertiary)
            .overlay { if let image { Image(uiImage: image).resizable().scaledToFill() } }
            .clipShape(.circle)
            .task(id: face) {
                if let data = try? await session.client.faceCrop(face, size: 120) { image = UIImage(data: data) }
            }
    }
}

struct ActivitySheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
