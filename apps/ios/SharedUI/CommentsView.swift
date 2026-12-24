import KeepboxCore
import SwiftUI

/// Comments on a file, folder, photo or album, with @mentions (both apps).
struct CommentsView: View {
    let target: CommentTarget
    let title: String
    let client: KeepboxClient
    /// The app's wording for an error (nil: say nothing, e.g. it signed the account out).
    var describe: (Error) -> String? = { $0.localizedDescription }
    @Environment(\.dismiss) private var dismiss
    @State private var thread: CommentThread?
    @State private var draft = ""
    /// Names picked from suggestions → their ids, turned into @{id} on sending.
    @State private var mentions: [String: UUID] = [:]
    @State private var suggestions: [Principal] = []
    @State private var sending = false
    @State private var error: String?
    @FocusState private var composing: Bool

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    if let thread {
                        if thread.comments.isEmpty {
                            ContentUnavailableView("No comments yet", systemImage: "bubble.left.and.bubble.right",
                                                   description: Text("Ask a question or leave a note. Type @ to mention someone."))
                                .listRowSeparator(.hidden)
                        }
                        ForEach(thread.comments) { comment in
                            CommentRow(comment: comment, text: thread.display(comment))
                                .id(comment.id)
                                .swipeActions {
                                    if comment.canDelete {
                                        Button("Delete", systemImage: "trash", role: .destructive) { delete(comment) }
                                    }
                                }
                        }
                    }
                }
                .listStyle(.plain)
                .onChange(of: thread?.comments.count) {
                    if let last = thread?.comments.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
                }
            }
            .overlay { if thread == nil { ProgressView() } }
            .safeAreaInset(edge: .bottom) { composer }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await load(markRead: true) }
            .task(id: mentionQuery) {
                guard let q = mentionQuery else { suggestions = []; return }
                try? await Task.sleep(for: .milliseconds(150))
                suggestions = (try? await client.mentionable(on: target, query: q)) ?? []
            }
        }
    }

    @ViewBuilder private var composer: some View {
        if thread?.canComment != false {
            VStack(spacing: 0) {
                if !suggestions.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack {
                            ForEach(suggestions) { person in
                                Button("@\(person.name)") { insert(person) }
                                    .buttonStyle(.bordered)
                            }
                        }
                        .padding(.horizontal)
                        .padding(.vertical, 6)
                    }
                }
                if let error { Text(error).font(.caption).foregroundStyle(.red).padding(.horizontal) }
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("Add a comment", text: $draft, axis: .vertical)
                        .lineLimit(1...5)
                        .focused($composing)
                        .padding(10)
                        .background(.fill.tertiary, in: .rect(cornerRadius: 18))
                        .accessibilityIdentifier("commentDraft")
                    Button(action: send) {
                        Image(systemName: "arrow.up.circle.fill").font(.system(size: 32))
                    }
                    .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
                    .accessibilityLabel("Send")
                }
                .padding(.horizontal)
                .padding(.vertical, 8)
            }
            .background(.bar)
        }
    }

    /// The word being typed after "@", if any.
    private var mentionQuery: String? {
        guard let word = draft.split(separator: " ", omittingEmptySubsequences: false).last, word.hasPrefix("@") else { return nil }
        let name = String(word.dropFirst())
        return name.contains(where: \.isNewline) ? nil : name
    }

    private func insert(_ person: Principal) {
        var words = draft.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        words.removeLast()
        words.append("@\(person.name) ")
        draft = words.joined(separator: " ")
        mentions[person.name] = person.id
        suggestions = []
    }

    private func load(markRead: Bool = false) async {
        do {
            thread = try await client.comments(on: target)
            if markRead { try? await client.markCommentsRead(on: target) }
        } catch {
            self.error = describe(error)
        }
    }

    private func send() {
        var body = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        // Longest names first, so "@Ann Lee" wins over "@Ann".
        for (name, id) in mentions.sorted(by: { $0.key.count > $1.key.count }) {
            body = body.replacingOccurrences(of: "@\(name)", with: "@{\(id.lower)}")
        }
        sending = true
        Task {
            defer { sending = false }
            do {
                try await client.addComment(on: target, body: body)
                draft = ""
                mentions = [:]
                error = nil
                await load()
            } catch {
                self.error = describe(error)
            }
        }
    }

    private func delete(_ comment: Comment) {
        Task {
            do {
                try await client.deleteComment(comment.id)
                await load()
            } catch {
                self.error = describe(error)
            }
        }
    }
}

private struct CommentRow: View {
    let comment: Comment
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(comment.author?.name ?? "Deleted account").font(.subheadline.bold())
                Text(comment.createdAt.formatted(.relative(presentation: .named)))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if comment.editedAt != nil { Text("edited").font(.caption).foregroundStyle(.secondary) }
            }
            Text(mentionsInBold(text))
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    /// "@Name" in bold.
    private func mentionsInBold(_ text: String) -> AttributedString {
        var result = AttributedString(text)
        for match in text.matches(of: /@[^\s@]+(?: [A-Z][^\s@]*)?/) {
            if let range = Range(match.range, in: result) { result[range].font = .body.bold() }
        }
        return result
    }
}
