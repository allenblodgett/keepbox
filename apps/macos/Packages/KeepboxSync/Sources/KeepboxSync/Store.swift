import Foundation
import KeepboxCore
import SQLite3

/// What one offline target remembers between passes (ADR-0042), in SQLite:
/// the server's tree as the feed last described it, what both sides agreed on
/// after the last sync, and the feed cursor. Not thread-safe: the engine (an
/// actor) is its only user.
public final class SyncStore {
    private var db: OpaquePointer?

    public init(file: URL) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard sqlite3_open(file.path, &db) == SQLITE_OK else { throw StoreError.open(file.path) }
        try exec("""
            pragma journal_mode = wal;
            pragma synchronous = normal;
            create table if not exists remote (
              id text primary key, parent text, name text not null, folder integer not null,
              version text, sha text, size integer, modified real not null);
            create table if not exists base (
              key text primary key, path text not null, node text not null, folder integer not null,
              version text, size integer not null, mtime real not null, inode integer not null);
            create index if not exists base_node on base (node);
            create table if not exists meta (k text primary key, v text);
            """)
    }

    deinit { sqlite3_close(db) }

    public enum StoreError: Error, CustomStringConvertible {
        case open(String), sql(String)
        public var description: String {
            switch self {
            case .open(let path): "Couldn’t open the sync database at \(path)"
            case .sql(let message): "Sync database: \(message)"
            }
        }
    }

    // MARK: meta

    public func meta(_ key: String) -> String? {
        var value: String?
        try? query("select v from meta where k = ?", [key]) { value = $0.text(0) }
        return value
    }

    public func setMeta(_ key: String, _ value: String?) throws {
        if let value {
            try run("insert into meta (k, v) values (?, ?) on conflict (k) do update set v = excluded.v", [key, value])
        } else {
            try run("delete from meta where k = ?", [key])
        }
    }

    // MARK: remote

    public func loadRemote() throws -> [UUID: RemoteItem] {
        var items: [UUID: RemoteItem] = [:]
        try query("select id, parent, name, folder, version, sha, size, modified from remote") { row in
            guard let id = row.uuid(0) else { return }
            items[id] = RemoteItem(
                id: id, parentId: row.uuid(1), name: row.text(2) ?? "", isFolder: row.int(3) == 1,
                versionId: row.uuid(4), sha256: row.text(5), size: row.optionalInt(6),
                modifiedAt: Date(timeIntervalSince1970: row.double(7))
            )
        }
        return items
    }

    public func upsertRemote(_ items: [RemoteItem]) throws {
        try transaction {
            for r in items {
                try run("""
                    insert into remote (id, parent, name, folder, version, sha, size, modified) values (?, ?, ?, ?, ?, ?, ?, ?)
                    on conflict (id) do update set parent = excluded.parent, name = excluded.name, folder = excluded.folder,
                      version = excluded.version, sha = excluded.sha, size = excluded.size, modified = excluded.modified
                    """, [r.id.lower, r.parentId?.lower, r.name, r.isFolder ? 1 : 0, r.versionId?.lower, r.sha256,
                          r.size, r.modifiedAt.timeIntervalSince1970])
            }
        }
    }

    public func deleteRemote(_ ids: [UUID]) throws {
        try transaction { for id in ids { try run("delete from remote where id = ?", [id.lower]) } }
    }

    public func clearRemote() throws { try run("delete from remote", []) }

    // MARK: base

    public func loadBase() throws -> [BaseItem] {
        var items: [BaseItem] = []
        try query("select path, node, folder, version, size, mtime, inode from base") { row in
            guard let node = row.uuid(1) else { return }
            items.append(BaseItem(path: row.text(0) ?? "", nodeId: node, isFolder: row.int(2) == 1,
                                  versionId: row.uuid(3), size: Int64(row.int(4)), mtime: row.double(5),
                                  inode: UInt64(bitPattern: Int64(row.int(6)))))
        }
        return items
    }

    public func upsertBase(_ b: BaseItem) throws {
        // A path holds one item: whatever was linked there before is replaced.
        try run("delete from base where node = ? and key <> ?", [b.nodeId.lower, key(b.path)])
        try run("""
            insert into base (key, path, node, folder, version, size, mtime, inode) values (?, ?, ?, ?, ?, ?, ?, ?)
            on conflict (key) do update set path = excluded.path, node = excluded.node, folder = excluded.folder,
              version = excluded.version, size = excluded.size, mtime = excluded.mtime, inode = excluded.inode
            """, [key(b.path), b.path, b.nodeId.lower, b.isFolder ? 1 : 0, b.versionId?.lower, b.size, b.mtime,
                  Int64(bitPattern: b.inode)])
    }

    /// Forgets a path and everything under it.
    public func deleteBase(path: String) throws {
        try run("delete from base where key = ? or key like ? escape '\\'", [key(path), Self.like(key(path)) + "/%"])
    }

    /// A folder (and what's in it) moved from one place to another.
    public func moveBase(from: String, to: String) throws {
        let rows = try loadBase().filter { key($0.path) == key(from) || isInside($0.path, from) }
        try transaction {
            for var b in rows {
                try run("delete from base where key = ?", [key(b.path)])
                b.path = to + b.path.dropFirst(from.count)
                try upsertBase(b)
            }
        }
    }

    // MARK: SQLite

    private static func like(_ s: String) -> String {
        s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "%", with: "\\%")
            .replacingOccurrences(of: "_", with: "\\_")
    }

    private func transaction(_ work: () throws -> Void) throws {
        try exec("begin")
        do {
            try work()
            try exec("commit")
        } catch {
            try? exec("rollback")
            throw error
        }
    }

    private func exec(_ sql: String) throws {
        var message: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &message) == SQLITE_OK else {
            let text = message.map { String(cString: $0) } ?? "error"
            sqlite3_free(message)
            throw StoreError.sql(text)
        }
    }

    private func prepare(_ sql: String, _ args: [Any?]) throws -> OpaquePointer? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw StoreError.sql(String(cString: sqlite3_errmsg(db)))
        }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (i, arg) in args.enumerated() {
            let n = Int32(i + 1)
            switch arg {
            case nil: sqlite3_bind_null(stmt, n)
            case let v as String: sqlite3_bind_text(stmt, n, v, -1, transient)
            case let v as Int: sqlite3_bind_int64(stmt, n, Int64(v))
            case let v as Int64: sqlite3_bind_int64(stmt, n, v)
            case let v as Double: sqlite3_bind_double(stmt, n, v)
            default: sqlite3_bind_null(stmt, n)
            }
        }
        return stmt
    }

    private func run(_ sql: String, _ args: [Any?]) throws {
        let stmt = try prepare(sql, args)
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_DONE else { throw StoreError.sql(String(cString: sqlite3_errmsg(db))) }
    }

    private func query(_ sql: String, _ args: [Any?] = [], row: (Row) -> Void) throws {
        let stmt = try prepare(sql, args)
        defer { sqlite3_finalize(stmt) }
        while sqlite3_step(stmt) == SQLITE_ROW { row(Row(stmt: stmt)) }
    }

    struct Row {
        let stmt: OpaquePointer?
        func text(_ i: Int32) -> String? { sqlite3_column_text(stmt, i).map { String(cString: $0) } }
        func int(_ i: Int32) -> Int { Int(sqlite3_column_int64(stmt, i)) }
        func optionalInt(_ i: Int32) -> Int64? { sqlite3_column_type(stmt, i) == SQLITE_NULL ? nil : sqlite3_column_int64(stmt, i) }
        func double(_ i: Int32) -> Double { sqlite3_column_double(stmt, i) }
        func uuid(_ i: Int32) -> UUID? { text(i).flatMap(UUID.init(uuidString:)) }
    }
}
