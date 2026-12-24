/**
 * Listing benchmark for row-level security (ADR-0013/0015).
 *
 *   node packages/db/bench/listing.ts [users=500] [nodesPerUser=200]
 *
 * Seeds a throwaway database (users with personal trees, a large team space
 * shared via a group, and random cross-user grants), then times the queries
 * the file browser will run, as an ordinary user, with RLS active.
 */
import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import { createDb, withPrincipal, withSystem } from '../src/index.ts';
import { createTestDatabase } from '../src/testing.ts';

const USERS = Number(process.argv[2] ?? 500);
const NODES_PER_USER = Number(process.argv[3] ?? 200);
const TEAM_NODES = 20_000;
const GRANTS = 5_000;

const db0 = await createTestDatabase();
const { db, close } = createDb(db0.url, { max: 4 });

try {
  const t0 = performance.now();
  await withSystem(db, async (tx) => {
    await tx.execute(sql`
      insert into identity.users (email, display_name)
      select 'u' || i || '@bench.test', 'User ' || i from generate_series(1, ${USERS}) i`);
    await tx.execute(sql`
      insert into authz.spaces (kind, name, owner_user_id)
      select 'personal', display_name, id from identity.users`);
    await tx.execute(sql`
      insert into authz.space_members (space_id, principal_type, principal_id, role)
      select id, 'user', owner_user_id, 'owner' from authz.spaces where kind = 'personal'`);

    // Personal trees: 10 top-level folders per user, the rest as files beneath them.
    await tx.execute(sql`
      insert into files.nodes (space_id, kind, name)
      select s.id, 'folder', 'Folder ' || f from authz.spaces s, generate_series(1, 10) f
      where s.kind = 'personal'`);
    await tx.execute(sql`
      insert into files.nodes (space_id, parent_id, kind, name)
      select p.space_id, p.id, 'file', 'file-' || f || '.jpg'
      from files.nodes p, generate_series(1, ${Math.max(1, Math.floor(NODES_PER_USER / 10) - 1)}) f
      where p.kind = 'folder' and p.parent_id is null`);

    // One big team space, shared with a group containing a tenth of the users.
    await tx.execute(sql`insert into authz.groups (name) values ('everyone-ish')`);
    await tx.execute(sql`
      insert into authz.group_members (group_id, user_id)
      select g.id, u.id from authz.groups g, identity.users u where right(u.email, 12) like '0@bench.test'`);
    await tx.execute(sql`insert into authz.spaces (kind, name) values ('team', 'Company')`);
    await tx.execute(sql`
      insert into authz.space_members (space_id, principal_type, principal_id, role)
      select s.id, 'group', g.id, 'editor' from authz.spaces s, authz.groups g where s.kind = 'team'`);
    await tx.execute(sql`
      insert into files.nodes (space_id, kind, name)
      select s.id, 'folder', 'Dept ' || d from authz.spaces s, generate_series(1, 20) d where s.kind = 'team'`);
    await tx.execute(sql`
      insert into files.nodes (space_id, parent_id, kind, name)
      select p.space_id, p.id, 'file', 'doc-' || f || '.pdf'
      from files.nodes p join authz.spaces s on s.id = p.space_id and s.kind = 'team',
           generate_series(1, ${TEAM_NODES / 20}) f
      where p.parent_id is null`);

    // Random cross-user folder grants.
    await tx.execute(sql`
      insert into authz.grants (resource_type, resource_id, principal_type, principal_id, role)
      select 'files.node', n.id, 'user', u.id, 'viewer'
      from (select id, row_number() over () as rn
              from (select id from files.nodes where kind = 'folder' order by random() limit ${GRANTS}) r) n
      join (select id, row_number() over (order by random()) as rn from identity.users) u
        on u.rn = (n.rn % ${USERS}) + 1
      on conflict do nothing`);
    await tx.execute(sql`analyze`);
  });
  const [{ n } = { n: 0 }] = await withSystem(db, (tx) =>
    tx.execute<{ n: number }>(sql`select count(*)::int as n from files.nodes`),
  );
  console.log(
    `seeded ${USERS} users, ${n} nodes, ~${GRANTS} grants in ${((performance.now() - t0) / 1000).toFixed(1)}s\n`,
  );

  // A user who is in the team group and has received grants.
  const [subject] = await withSystem(db, (tx) =>
    tx.execute<{ id: string; folder: string; team_folder: string; other_folder: string }>(sql`
      select u.id,
        (select n.id from files.nodes n join authz.spaces s on s.id = n.space_id
           where s.owner_user_id = u.id and n.parent_id is null limit 1) as folder,
        (select n.id from files.nodes n join authz.spaces s on s.id = n.space_id and s.kind = 'team'
           where n.parent_id is null limit 1) as team_folder,
        (select n.id from files.nodes n join authz.spaces s on s.id = n.space_id
           where s.kind = 'personal' and s.owner_user_id <> u.id and n.parent_id is null limit 1) as other_folder
      from identity.users u join authz.group_members gm on gm.user_id = u.id
      where exists (select 1 from authz.grants g where g.principal_id = u.id)
      limit 1`),
  );
  if (!subject) throw new Error('no suitable benchmark subject');

  const queries: [string, ReturnType<typeof sql>][] = [
    [
      'list own folder',
      sql`select id, name from files.nodes where parent_id = ${subject.folder}::uuid order by lower(name) limit 200`,
    ],
    [
      'list team folder (via group)',
      sql`select id, name from files.nodes where parent_id = ${subject.team_folder}::uuid order by lower(name) limit 200`,
    ],
    [
      'shared with me (grants)',
      sql`
      select n.id, n.name from authz.grants g join files.nodes n on n.id = g.resource_id
      where g.principal_id = ${subject.id}::uuid and g.resource_type = 'files.node'`,
    ],
    [
      'effective_role on a file',
      sql`
      select authz.effective_role('files.node', (select id from files.nodes where parent_id = ${subject.team_folder}::uuid limit 1))`,
    ],
    [
      'denied: other user’s folder',
      sql`select id, name from files.nodes where parent_id = ${subject.other_folder}::uuid`,
    ],
  ];

  if (process.env.EXPLAIN) {
    for (const [name, query] of queries) {
      const plan = await withPrincipal(db, subject.id, (tx) =>
        tx.execute<{ 'QUERY PLAN': string }>(
          sql`explain (analyze, costs off, timing off) ${query}`,
        ),
      );
      console.log(`--- ${name}\n${plan.map((r) => r['QUERY PLAN']).join('\n')}\n`);
    }
  }

  console.log('query'.padEnd(32), 'rows'.padStart(6), 'p50 ms'.padStart(9), 'p95 ms'.padStart(9));
  for (const [name, query] of queries) {
    const times: number[] = [];
    let rows = 0;
    for (let i = 0; i < 60; i++) {
      const start = performance.now();
      const result = await withPrincipal(db, subject.id, (tx) => tx.execute(query));
      if (i >= 10) times.push(performance.now() - start); // discard warm-up
      rows = result.length;
    }
    times.sort((a, b) => a - b);
    const pct = (p: number) => times[Math.floor((times.length - 1) * p)]!.toFixed(2);
    console.log(
      name.padEnd(32),
      String(rows).padStart(6),
      pct(0.5).padStart(9),
      pct(0.95).padStart(9),
    );
  }
  console.log(
    '\n(times include the withPrincipal transaction: BEGIN, group lookup, set_config, COMMIT)',
  );
} finally {
  await close();
  await db0.drop();
}
