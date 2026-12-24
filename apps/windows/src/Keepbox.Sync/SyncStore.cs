using Microsoft.Data.Sqlite;

namespace Keepbox.Sync;

/// <summary>
/// What one target remembers between passes, in SQLite (same layout as the Mac's):
/// the server's tree as the feed last described it, what both sides agreed on
/// after the last sync, and the feed cursor. Used by one engine at a time.
/// </summary>
public sealed class SyncStore : IDisposable
{
    readonly SqliteConnection db;

    public SyncStore(string file)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(file))!);
        db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = file, Pooling = false }.ToString());
        db.Open();
        Exec("""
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
            """);
    }

    public void Dispose() => db.Dispose();

    // ---- meta

    public string? Meta(string key) =>
        Scalar("select v from meta where k = $k", ("$k", key)) as string;

    public void SetMeta(string key, string? value)
    {
        if (value is null) Exec("delete from meta where k = $k", ("$k", key));
        else Exec("insert into meta (k, v) values ($k, $v) on conflict (k) do update set v = excluded.v", ("$k", key), ("$v", value));
    }

    // ---- remote

    public Dictionary<Guid, RemoteItem> LoadRemote()
    {
        var items = new Dictionary<Guid, RemoteItem>();
        using var cmd = Command("select id, parent, name, folder, version, sha, size, modified from remote");
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var id = Guid.Parse(r.GetString(0));
            items[id] = new RemoteItem(id, GuidOrNull(r, 1), r.GetString(2), r.GetInt64(3) == 1, GuidOrNull(r, 4),
                r.IsDBNull(5) ? null : r.GetString(5), r.IsDBNull(6) ? null : r.GetInt64(6),
                DateTimeOffset.FromUnixTimeMilliseconds((long)(r.GetDouble(7) * 1000)));
        }
        return items;
    }

    public void UpsertRemote(IEnumerable<RemoteItem> items) => Transaction(() =>
    {
        foreach (var i in items)
            Exec("""
                insert into remote (id, parent, name, folder, version, sha, size, modified) values ($id, $p, $n, $f, $v, $s, $z, $m)
                on conflict (id) do update set parent = excluded.parent, name = excluded.name, folder = excluded.folder,
                  version = excluded.version, sha = excluded.sha, size = excluded.size, modified = excluded.modified
                """, ("$id", L(i.Id)), ("$p", L(i.ParentId)), ("$n", i.Name), ("$f", i.IsFolder ? 1 : 0), ("$v", L(i.VersionId)),
                ("$s", i.Sha256), ("$z", i.Size), ("$m", i.ModifiedAt.ToUnixTimeMilliseconds() / 1000.0));
    });

    public void DeleteRemote(IEnumerable<Guid> ids) => Transaction(() =>
    {
        foreach (var id in ids) Exec("delete from remote where id = $id", ("$id", L(id)));
    });

    public void ClearRemote() => Exec("delete from remote");

    // ---- base

    public List<BaseItem> LoadBase()
    {
        var items = new List<BaseItem>();
        using var cmd = Command("select path, node, folder, version, size, mtime, inode from base");
        using var r = cmd.ExecuteReader();
        while (r.Read())
            items.Add(new BaseItem(r.GetString(0), Guid.Parse(r.GetString(1)), r.GetInt64(2) == 1, GuidOrNull(r, 3),
                r.GetInt64(4), r.GetDouble(5), unchecked((ulong)r.GetInt64(6))));
        return items;
    }

    public void UpsertBase(BaseItem b)
    {
        // A path holds one item: whatever was linked there before is replaced.
        Exec("delete from base where node = $n and key <> $k", ("$n", L(b.NodeId)), ("$k", Planner.Key(b.Path)));
        Exec("""
            insert into base (key, path, node, folder, version, size, mtime, inode) values ($k, $p, $n, $f, $v, $s, $m, $i)
            on conflict (key) do update set path = excluded.path, node = excluded.node, folder = excluded.folder,
              version = excluded.version, size = excluded.size, mtime = excluded.mtime, inode = excluded.inode
            """, ("$k", Planner.Key(b.Path)), ("$p", b.Path), ("$n", L(b.NodeId)), ("$f", b.IsFolder ? 1 : 0),
            ("$v", L(b.VersionId)), ("$s", b.Size), ("$m", b.Mtime), ("$i", unchecked((long)b.FileId)));
    }

    /// <summary>Forgets a path and everything under it.</summary>
    public void DeleteBase(string path) =>
        Exec("delete from base where key = $k or substr(key, 1, length($k) + 1) = $k || '/'", ("$k", Planner.Key(path)));

    /// <summary>A folder (and what's in it) moved from one place to another.</summary>
    public void MoveBase(string from, string to)
    {
        var rows = LoadBase().Where(b => Planner.Key(b.Path) == Planner.Key(from) || Planner.IsInside(b.Path, from)).ToList();
        Transaction(() =>
        {
            foreach (var b in rows)
            {
                Exec("delete from base where key = $k", ("$k", Planner.Key(b.Path)));
                UpsertBase(b with { Path = to + b.Path[from.Length..] });
            }
        });
    }

    // ---- SQLite

    static string? L(Guid? id) => id is { } g ? g.ToString("D").ToLowerInvariant() : null;
    static Guid? GuidOrNull(SqliteDataReader r, int i) => r.IsDBNull(i) ? null : Guid.Parse(r.GetString(i));

    SqliteCommand Command(string sql, params (string Name, object? Value)[] args)
    {
        var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        cmd.Transaction = current;
        foreach (var (name, value) in args) cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
        return cmd;
    }

    void Exec(string sql, params (string Name, object? Value)[] args)
    {
        using var cmd = Command(sql, args);
        cmd.ExecuteNonQuery();
    }

    object? Scalar(string sql, params (string Name, object? Value)[] args)
    {
        using var cmd = Command(sql, args);
        var value = cmd.ExecuteScalar();
        return value is DBNull ? null : value;
    }

    SqliteTransaction? current;

    void Transaction(Action work)
    {
        if (current is not null) { work(); return; } // nested: part of the outer one
        using var tx = db.BeginTransaction();
        current = tx;
        try
        {
            work();
            tx.Commit();
        }
        finally
        {
            current = null;
        }
    }
}
