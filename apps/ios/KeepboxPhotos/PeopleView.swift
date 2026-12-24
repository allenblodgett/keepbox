import KeepboxCore
import SwiftUI

/// People found in your photos (face recognition, CLOUD-44), per library.
struct PeopleView: View {
    @Environment(PhotosSession.self) private var session
    @State private var libraries: [Library] = []
    @State private var loaded = false
    @State private var error: String?

    struct Library: Identifiable {
        let space: Space
        var settings: FaceSettings
        var people: [Person]
        var hidden: [Person] = []
        var suggestions: [FaceSuggestion] = []
        var id: UUID { space.id }
    }
    @State private var reviewing: Library?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                ForEach($libraries) { $library in
                    VStack(alignment: .leading, spacing: 12) {
                        if libraries.count > 1 {
                            Text(library.space.isPersonal ? "My library" : library.space.name).font(.title3.bold())
                        }
                        content(for: $library)
                    }
                }
            }
            .padding()
        }
        .overlay {
            if !loaded { ProgressView() }
            else if let error, libraries.isEmpty { ContentUnavailableView("Can’t load people", systemImage: "person.crop.circle.badge.exclamationmark", description: Text(error)) }
        }
        .navigationTitle("People")
        // Counts and names refresh when you come back (onAppear below).
        .navigationDestination(for: PersonRoute.self) { route in
            PersonView(person: route.person, others: route.others) { _ in }
        }
        .sheet(item: $reviewing, onDismiss: { Task { await load() } }) { library in
            SuggestionsView(suggestions: library.suggestions)
        }
        .refreshable { await load() }
        .task { if !loaded { await load() } }
        // Back from a person, after fixing faces: counts and names change.
        .onAppear { if loaded { Task { await load() } } }
    }

    @ViewBuilder private func content(for library: Binding<Library>) -> some View {
        let settings = library.wrappedValue.settings
        if !settings.allowed {
            Label("Your administrator hasn’t turned on face recognition for this server.", systemImage: "info.circle")
                .foregroundStyle(.secondary)
        } else if !settings.enabled {
            VStack(alignment: .leading, spacing: 8) {
                Text("Find people in your photos").font(.headline)
                Text("Faces are recognised on your own server; nothing leaves it.").font(.subheadline).foregroundStyle(.secondary)
                if settings.canChange {
                    Button("Turn On Face Recognition") { turnOn(library) }.buttonStyle(.borderedProminent)
                } else {
                    Text("Ask the library’s owner to turn it on.").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.fill.tertiary, in: .rect(cornerRadius: 16))
        } else {
            if settings.total > 0 && settings.scanned < settings.total {
                ProgressView("Looking for faces: \(settings.scanned) of \(settings.total) photos", value: Double(settings.scanned), total: Double(settings.total))
                    .font(.caption)
            }
            let people = library.wrappedValue.people
            if !library.wrappedValue.suggestions.isEmpty {
                Button {
                    reviewing = library.wrappedValue
                } label: {
                    Label("Review \(library.wrappedValue.suggestions.count) suggestions", systemImage: "person.crop.circle.badge.questionmark")
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.bordered)
            }
            if people.isEmpty {
                Text("No people yet. They appear as photos are scanned.").foregroundStyle(.secondary)
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 16)], spacing: 18) {
                    ForEach(people) { person in
                        NavigationLink(value: PersonRoute(person: person, others: people.filter { $0.id != person.id })) {
                            PersonBadge(person: person)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if !library.wrappedValue.hidden.isEmpty {
                NavigationLink {
                    HiddenPeopleView(people: library.wrappedValue.hidden) { Task { await load() } }
                } label: {
                    Label("Hidden people (\(library.wrappedValue.hidden.count))", systemImage: "eye.slash")
                }
                .padding(.top, 4)
            }
        }
    }

    private func load() async {
        do {
            let spaces = try await session.client.spaces()
            var found: [Library] = []
            for space in spaces {
                guard let settings = try? await session.client.faceSettings(space.id) else { continue }
                let people = settings.enabled ? ((try? await session.client.people(in: space.id)) ?? []) : []
                let hidden = settings.enabled ? ((try? await session.client.people(in: space.id, hidden: true)) ?? []) : []
                let suggestions = settings.enabled && space.canEdit ? ((try? await session.client.faceSuggestions(in: space.id)) ?? []) : []
                found.append(Library(
                    space: space, settings: settings,
                    people: people.sorted { ($0.name == nil ? 1 : 0, -$0.photoCount) < ($1.name == nil ? 1 : 0, -$1.photoCount) },
                    hidden: hidden, suggestions: suggestions
                ))
            }
            libraries = found.sorted { $0.space.isPersonal && !$1.space.isPersonal }
            error = nil
        } catch {
            self.error = session.message(for: error)
        }
        loaded = true
    }

    private func turnOn(_ library: Binding<Library>) {
        Task {
            do {
                try await session.client.setFaceRecognition(library.wrappedValue.space.id, enabled: true)
                library.wrappedValue.settings = try await session.client.faceSettings(library.wrappedValue.space.id)
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}

/// A round face crop and a name.
struct PersonBadge: View {
    let person: Person
    @Environment(PhotosSession.self) private var session
    @State private var face: UIImage?

    var body: some View {
        VStack(spacing: 6) {
            Circle()
                .fill(.fill.tertiary)
                .overlay { if let face { Image(uiImage: face).resizable().scaledToFill() } else { Image(systemName: "person.fill").font(.title).foregroundStyle(.secondary) } }
                .clipShape(.circle)
                .aspectRatio(1, contentMode: .fit)
            Text(person.name ?? "Add a name").font(.subheadline).lineLimit(1).foregroundStyle(person.name == nil ? .secondary : .primary)
            Text("\(person.photoCount) photos").font(.caption2).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
        .task(id: person.coverFaceId) {
            guard let id = person.coverFaceId, let data = try? await session.client.faceCrop(id, size: 240) else { return }
            face = UIImage(data: data)
        }
    }
}

/// One person's photos, with naming and hiding.
struct PersonView: View {
    let person: Person
    /// Others in the same library (to merge with).
    let others: [Person]
    let changed: (Person) -> Void
    @State private var merging = false
    @Environment(PhotosSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var naming = false
    @State private var name = ""
    @State private var current: Person?
    @State private var error: String?

    var body: some View {
        TimelineView(title: (current ?? person).name ?? "Unnamed person", filter: .person(person))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button((current ?? person).name == nil ? "Add a Name" : "Rename", systemImage: "pencil") {
                            name = (current ?? person).name ?? ""
                            naming = true
                        }
                        if !others.isEmpty {
                            Button("Merge with…", systemImage: "person.2.circle") { merging = true }
                        }
                        Button("Hide This Person", systemImage: "eye.slash") { hide() }
                    } label: {
                        Image(systemName: "ellipsis").accessibilityLabel("Person options")
                    }
                }
            }
            .sheet(isPresented: $merging) {
                NavigationStack {
                    List(others) { other in
                        Button { merge(into: other) } label: {
                            HStack { PersonBadge(person: other).frame(width: 64); Text(other.name ?? "Unnamed") }
                        }
                        .tint(.primary)
                    }
                    .navigationTitle("Same person as…")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { merging = false } } }
                }
            }
            .sheet(isPresented: $naming) {
                NameOrMergeSheet(current: (current ?? person).name ?? "", others: others) { name in
                    naming = false
                    self.name = name
                    rename()
                } merge: { other in
                    naming = false
                    merge(into: other)
                }
                .presentationDetents([.medium, .large])
            }
            .alert("Something went wrong", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(error ?? "") }
    }

    private func rename() {
        let newName = name.trimmingCharacters(in: .whitespaces)
        Task {
            do {
                try await session.client.renamePerson(person.id, to: newName)
                var updated = current ?? person
                updated.name = newName
                current = updated
                changed(updated)
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    /// This person's faces join the other (found twice, the same person).
    private func merge(into other: Person) {
        Task {
            do {
                try await session.client.mergePeople(into: other.id, from: [person.id])
                merging = false
                var gone = current ?? person
                gone.hidden = true // leaves the list
                changed(gone)
                dismiss()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    private func hide() {
        Task {
            do {
                try await session.client.hidePerson(person.id, true)
                var updated = current ?? person
                updated.hidden = true
                changed(updated)
                dismiss()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}

/// "Is this Allen?" — yes puts them together, no is remembered.
private struct SuggestionsView: View {
    @State var suggestions: [FaceSuggestion]
    @Environment(PhotosSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                ForEach(suggestions) { suggestion in
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 16) {
                            if let face = suggestion.faceId ?? suggestion.fromCoverFaceId {
                                FaceCrop(face: face).frame(width: 72, height: 72)
                            }
                            Image(systemName: "arrow.right").foregroundStyle(.secondary)
                            if let cover = suggestion.person.coverFaceId {
                                FaceCrop(face: cover).frame(width: 72, height: 72)
                            }
                        }
                        Text("Is this \(suggestion.person.name)?").font(.headline)
                        HStack {
                            Button("Yes") { answer(suggestion, true) }.buttonStyle(.borderedProminent)
                            Button("No") { answer(suggestion, false) }.buttonStyle(.bordered)
                        }
                    }
                    .padding(.vertical, 6)
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .overlay { if suggestions.isEmpty { ContentUnavailableView("All done", systemImage: "checkmark.circle") } }
            .navigationTitle("Suggestions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }

    private func answer(_ suggestion: FaceSuggestion, _ same: Bool) {
        Task {
            do {
                try await session.client.answer(suggestion, same: same)
                suggestions.removeAll { $0.id == suggestion.id }
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}

/// People you've hidden, to bring back.
private struct HiddenPeopleView: View {
    @State var people: [Person]
    let changed: () -> Void
    @Environment(PhotosSession.self) private var session

    var body: some View {
        List(people) { person in
            HStack {
                PersonBadge(person: person).frame(width: 64)
                Text(person.name ?? "Unnamed")
                Spacer()
                Button("Unhide") {
                    Task {
                        try? await session.client.hidePerson(person.id, false)
                        people.removeAll { $0.id == person.id }
                        changed()
                    }
                }
                .buttonStyle(.bordered)
            }
        }
        .navigationTitle("Hidden People")
    }
}

/// Naming a person, or saying they're someone already known (a merge).
private struct NameOrMergeSheet: View {
    let current: String
    let others: [Person]
    let save: (String) -> Void
    let merge: (Person) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var confirming: Person?
    @FocusState private var focused: Bool

    /// Known people whose names match what's typed.
    private var matches: [Person] {
        let typed = name.trimmingCharacters(in: .whitespaces).lowercased()
        let named = others.filter { $0.name != nil }
        guard !typed.isEmpty else { return named }
        return named.filter { $0.name!.lowercased().contains(typed) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    TextField("Name", text: $name)
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit(saveTyped)
                        .accessibilityIdentifier("personName")
                    Button("Save as a new name", systemImage: "person.badge.plus", action: saveTyped)
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                if !matches.isEmpty {
                    Section {
                        ForEach(matches) { other in
                            Button { confirming = other } label: {
                                HStack(spacing: 12) {
                                    PersonBadge(person: other).frame(width: 56)
                                    VStack(alignment: .leading) {
                                        Text(other.name ?? "")
                                        Text("\(other.photoCount) photos").font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            .tint(.primary)
                        }
                    } header: {
                        Text("Or the same person as")
                    } footer: {
                        Text("Merging puts all their photos together under one person.")
                    }
                }
            }
            .navigationTitle("Who is this?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .confirmationDialog(
                "Merge with \(confirming?.name ?? "them")?",
                isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                titleVisibility: .visible
            ) {
                Button("Merge") { if let other = confirming { merge(other) } }
            } message: {
                Text("They’re the same person: their photos go together.")
            }
            .onAppear {
                name = current
                focused = true
            }
        }
    }

    /// Typing an existing name exactly means that person: offer to merge instead of a duplicate.
    private func saveTyped() {
        let typed = name.trimmingCharacters(in: .whitespaces)
        guard !typed.isEmpty else { return }
        if let same = others.first(where: { $0.name?.caseInsensitiveCompare(typed) == .orderedSame }) {
            confirming = same
        } else {
            save(typed)
        }
    }
}

/// Fixing a wrong grouping: says who faces are (someone known or a new
/// name), or that they aren't the person they were put with. Only these faces
/// move, and they stay where they're put; everyone else's photos are untouched.
struct WhoIsThisSheet: View {
    enum Source {
        /// One face in a photo.
        case face(Face)
        /// Photos chosen on a person's page: their face in each.
        case photos([MediaAsset], of: Person)
    }

    let source: Source
    let spaceId: UUID
    let done: () -> Void
    @Environment(PhotosSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var faces: [UUID] = []
    @State private var people: [Person] = []
    @State private var name = ""
    @State private var busy = false
    @State private var loaded = false
    @State private var error: String?

    private var current: (id: UUID, name: String?)? {
        switch source {
        case .face(let face): face.personId.map { ($0, face.personName) }
        case .photos(_, let person): (person.id, person.name)
        }
    }

    private var matches: [Person] {
        let typed = name.trimmingCharacters(in: .whitespaces).lowercased()
        let others = people.filter { $0.id != current?.id && $0.name != nil }
        return typed.isEmpty ? others : others.filter { $0.name!.lowercased().contains(typed) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(faces.prefix(12), id: \.self) { FaceCrop(face: $0).frame(width: 52, height: 52) }
                        }
                    }
                    .overlay { if !loaded { ProgressView() } }
                    .frame(minHeight: 52)
                } footer: {
                    if loaded {
                        Text(faces.isEmpty ? "No faces of \(current?.name ?? "this person") in the photos chosen."
                             : faces.count == 1 ? "Only this face changes." : "\(faces.count) faces change; the rest of their photos stay as they are.")
                    }
                }
                Section {
                    TextField("Name", text: $name)
                        .textContentType(.name)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(useTypedName)
                        .accessibilityIdentifier("whoName")
                    Button("Use This Name", systemImage: "person.badge.plus", action: useTypedName)
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || faces.isEmpty || busy)
                } footer: {
                    Text("A name someone already has puts them with that person.")
                }
                if !matches.isEmpty {
                    Section("Someone already known") {
                        ForEach(matches) { person in
                            Button { run { client, face in try await client.assignFace(face, to: person.id) } } label: {
                                HStack(spacing: 12) {
                                    PersonBadge(person: person).frame(width: 48)
                                    VStack(alignment: .leading) {
                                        Text(person.name ?? "")
                                        Text("\(person.photoCount) photos").font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            .tint(.primary)
                            .disabled(faces.isEmpty || busy)
                        }
                    }
                }
                if let current {
                    Section {
                        Button("Not \(current.name ?? "This Person")", systemImage: "person.crop.circle.badge.xmark", role: .destructive) {
                            run { client, face in try await client.notThisPerson(face: face, person: current.id) }
                        }
                        .disabled(faces.isEmpty || busy)
                        .accessibilityIdentifier("notThisPerson")
                    } footer: {
                        Text("They’re taken out and never grouped with \(current.name ?? "this person") again.")
                    }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("Who Is This?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                // Up here, it works with the keyboard up (a tap in the list first just closes it).
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() } else {
                        Button("Save", action: useTypedName)
                            .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || faces.isEmpty)
                            .accessibilityIdentifier("whoSave")
                    }
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        people = ((try? await session.client.people(in: spaceId)) ?? [])
            .sorted { ($0.name ?? "~").localizedStandardCompare($1.name ?? "~") == .orderedAscending }
        switch source {
        case .face(let face):
            faces = [face.id]
        case .photos(let assets, let person):
            // Each photo's own faces: the person's face list is capped, a photo's isn't.
            let client = session.client
            faces = await withTaskGroup(of: [UUID].self) { group in
                for asset in assets {
                    group.addTask { ((try? await client.faces(in: asset.id)) ?? []).filter { $0.personId == person.id }.map(\.id) }
                }
                var all: [UUID] = []
                for await found in group { all += found }
                return all
            }
        }
        loaded = true
    }

    private func useTypedName() {
        let typed = name.trimmingCharacters(in: .whitespaces)
        guard !typed.isEmpty else { return }
        run { client, face in try await client.nameFace(face, as: typed) }
    }

    private func run(_ each: @escaping (KeepboxClient, UUID) async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                for face in faces { try await each(session.client, face) }
                done()
                dismiss()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}
