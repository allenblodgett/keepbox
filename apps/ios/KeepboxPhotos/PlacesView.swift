import KeepboxCore
import SwiftUI

/// Photos grouped by city and country (as on the web).
struct PlacesView: View {
    @Environment(PhotosSession.self) private var session
    @State private var places: [Place] = []
    @State private var loaded = false

    var body: some View {
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 14)], spacing: 18) {
                ForEach(places) { place in
                    NavigationLink { TimelineView(title: place.label, filter: .place(place.label)) } label: {
                        PlaceCard(place: place)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding()
        }
        .overlay {
            if !loaded { ProgressView() }
            else if places.isEmpty {
                ContentUnavailableView("No places yet", systemImage: "mappin.and.ellipse",
                                       description: Text("Photos with a location (most phones record one) are grouped here by city and country."))
            }
        }
        .navigationTitle("Places")
        .task {
            places = (try? await session.client.places()) ?? []
            loaded = true
        }
    }
}

private struct PlaceCard: View {
    let place: Place
    @Environment(PhotosSession.self) private var session
    @State private var cover: UIImage?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Color(.secondarySystemFill)
                .aspectRatio(1, contentMode: .fit)
                .overlay { if let cover { Image(uiImage: cover).resizable().scaledToFill() } }
                .clipShape(.rect(cornerRadius: 12))
            Text(place.label).font(.subheadline.bold()).lineLimit(1)
            Text("\(place.count) \(place.count == 1 ? "item" : "items")").font(.caption).foregroundStyle(.secondary)
        }
        .task {
            guard let asset = try? await session.client.mediaAsset(place.coverAssetId).asset else { return }
            cover = await MediaImages.shared.image(asset, .thumb, client: session.client)
        }
    }
}
