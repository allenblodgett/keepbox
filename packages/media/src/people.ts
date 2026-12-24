import { authorize, forbidden, invalid, notFound } from '@keepbox/authz';
import { elevated, schema, withPrincipal, withSystem, type Database, type Tx } from '@keepbox/db';
import type { StoragePools } from '@keepbox/files';
import { publishEvent } from '@keepbox/queue';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import sharp from 'sharp';
import {
  regroup,
  suggestions as findSuggestions,
  type GroupFace,
  type GroupPerson,
} from './grouping.ts';

/**
 * People in Photos (CLOUD-44): faces found in a library, grouped into
 * people, named and corrected by the library's members.
 *
 * Face recognition is biometric processing, so it is off unless BOTH the
 * installation allows it (an admin) and the library opts in (its owners).
 * Turning it off at either level forgets every face it found. Each switch
 * is recorded in the audit log.
 */

const spaceRef = (id: string) => ({ type: 'authz.space' as const, id });
const NAME_MAX = 100;

// A type (not an interface) so it fits postgres row typing.
export type PersonSummary = {
  id: string;
  name: string | null;
  hidden: boolean;
  /** Faces in photos that aren't in the trash. */
  faceCount: number;
  photoCount: number;
  /** The face shown for this person. */
  coverFaceId: string | null;
};

export interface FaceOnPhoto {
  id: string;
  box: { x: number; y: number; w: number; h: number };
  personId: string | null;
  personName: string | null;
  locked: boolean;
}

export type SuggestionView =
  | {
      kind: 'face';
      faceId: string;
      assetId: string;
      person: { id: string; name: string; coverFaceId: string | null };
      score: number;
    }
  | {
      kind: 'person';
      fromPersonId: string;
      fromCoverFaceId: string | null;
      fromFaceCount: number;
      person: { id: string; name: string; coverFaceId: string | null };
      score: number;
    };

async function audit(
  tx: Tx,
  action: string,
  actorId: string,
  resource: { type: string; id: string } | null,
  details: Record<string, unknown>,
) {
  await elevated(tx, () =>
    tx.insert(schema.auditEvents).values({
      action,
      actorUserId: actorId,
      resourceType: resource?.type ?? null,
      resourceId: resource?.id ?? null,
      details,
    }),
  );
}

/** Whether the installation allows face recognition at all. */
export async function facesAllowed(tx: Tx) {
  const [row] = await tx.select({ on: schema.instance.facesEnabled }).from(schema.instance);
  return row?.on ?? false;
}

/** Whether faces are looked for in this library right now (installation AND library). */
export async function facesActive(tx: Tx, spaceId: string) {
  if (!(await facesAllowed(tx))) return false;
  const [row] = await tx
    .select({ on: schema.librarySettings.facesEnabled })
    .from(schema.librarySettings)
    .where(eq(schema.librarySettings.spaceId, spaceId));
  return row?.on ?? false;
}

/** Deletes every face and person (in one library, or everywhere) and resets detection. */
async function forgetFaces(tx: Tx, spaceId: string | null) {
  await elevated(tx, async () => {
    const where = spaceId ? eq(schema.people.spaceId, spaceId) : undefined;
    await tx.delete(schema.faces).where(spaceId ? eq(schema.faces.spaceId, spaceId) : undefined);
    await tx.delete(schema.people).where(where);
    await tx
      .update(schema.assets)
      .set({ facesAt: null, facesError: null })
      .where(spaceId ? eq(schema.assets.spaceId, spaceId) : sql`faces_at is not null`);
    if (spaceId) {
      await tx
        .update(schema.librarySettings)
        .set({ regroupedAt: null })
        .where(eq(schema.librarySettings.spaceId, spaceId));
    } else {
      await tx.update(schema.librarySettings).set({ regroupedAt: null, facesEnabled: false });
    }
  });
}

/** Removes people left without any faces. */
async function dropEmptyPeople(tx: Tx, spaceId: string) {
  await tx.execute(sql`
    delete from media.people p where p.space_id = ${spaceId}::uuid
      and not exists (select 1 from media.faces f where f.person_id = p.id)`);
}

export class People {
  readonly #db: Database;
  readonly #pools: StoragePools;

  constructor(db: Database, pools: StoragePools) {
    this.#db = db;
    this.#pools = pools;
  }

  #as<T>(userId: string, fn: (tx: Tx) => Promise<T>) {
    return withPrincipal(this.#db, userId, fn);
  }

  // ------------------------------------------------------------------ settings

  /** The installation switch (admins only; the route checks that). */
  async instanceSettings() {
    return withSystem(this.#db, async (tx) => ({ enabled: await facesAllowed(tx) }));
  }

  /** Allows or forbids face recognition on this installation. Off forgets every face. */
  async setInstanceEnabled(actorId: string, enabled: boolean) {
    await withSystem(this.#db, async (tx) => {
      if ((await facesAllowed(tx)) === enabled) return;
      const updated = await tx
        .update(schema.instance)
        .set({ facesEnabled: enabled })
        .returning({ on: schema.instance.facesEnabled });
      if (!updated.length) throw new Error('The installation settings row is missing');
      if (!enabled) await forgetFaces(tx, null);
      await audit(
        tx,
        enabled ? 'faces.instance.enabled' : 'faces.instance.disabled',
        actorId,
        null,
        {},
      );
    });
  }

  /** A library's face settings, as its member sees them. */
  async settings(userId: string, spaceId: string) {
    return this.#as(userId, async (tx) => {
      const role = await authorize(tx, 'view', spaceRef(spaceId));
      const allowed = await facesAllowed(tx);
      const [row] = await tx
        .select()
        .from(schema.librarySettings)
        .where(eq(schema.librarySettings.spaceId, spaceId));
      const [progress] = await tx.execute<{ total: number; done: number }>(sql`
        select count(*)::int as total, count(*) filter (where faces_at > 'epoch'::timestamptz)::int as done from media.assets
        where space_id = ${spaceId}::uuid and trashed_at is null`);
      return {
        /** The installation allows face recognition. */
        allowed,
        enabled: allowed && (row?.facesEnabled ?? false),
        /** Owners switch it on and off. */
        canChange: role === 'owner',
        canEdit: role === 'owner' || role === 'editor',
        scanned: progress?.done ?? 0,
        total: progress?.total ?? 0,
      };
    });
  }

  /**
   * Switches face recognition on or off for a library (its owners). On
   * looks at everything already there; off forgets every face found.
   */
  async setEnabled(userId: string, spaceId: string, enabled: boolean) {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'manage_members', spaceRef(spaceId));
      if (enabled && !(await facesAllowed(tx))) {
        throw forbidden('Face recognition is turned off for this installation');
      }
      const [row] = await tx
        .select()
        .from(schema.librarySettings)
        .where(eq(schema.librarySettings.spaceId, spaceId));
      if ((row?.facesEnabled ?? false) === enabled) return;
      const values = { facesEnabled: enabled, facesChangedBy: userId, facesChangedAt: new Date() };
      await tx
        .insert(schema.librarySettings)
        .values({ spaceId, ...values })
        .onConflictDoUpdate({ target: schema.librarySettings.spaceId, set: values });
      if (enabled) await publishEvent(tx, 'media.faces.scan@v1', { spaceId }, { actorId: userId });
      else await forgetFaces(tx, spaceId);
      await audit(
        tx,
        enabled ? 'faces.library.enabled' : 'faces.library.disabled',
        userId,
        spaceRef(spaceId),
        {},
      );
    });
  }

  // -------------------------------------------------------------------- people

  async list(userId: string, spaceId: string, options: { hidden?: boolean } = {}) {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'view', spaceRef(spaceId));
      const rows = await tx.execute<PersonSummary>(sql`
        select p.id, p.name, p.hidden,
          count(f.id)::int as "faceCount",
          count(distinct f.asset_id)::int as "photoCount",
          coalesce(
            (select c.id from media.faces c where c.id = p.cover_face_id),
            (select c.id from media.faces c join media.assets ca on ca.id = c.asset_id
              where c.person_id = p.id and ca.trashed_at is null
              order by c.locked desc, c.score * c.box_w desc limit 1)
          ) as "coverFaceId"
        from media.people p
        join media.faces f on f.person_id = p.id
        join media.assets a on a.id = f.asset_id and a.trashed_at is null
        where p.space_id = ${spaceId}::uuid and p.hidden = ${options.hidden ?? false}
        group by p.id
        order by (p.name is null), count(f.id) desc, lower(p.name)`);
      return [...rows];
    });
  }

  async get(userId: string, personId: string) {
    return this.#as(userId, async (tx) => {
      const [person] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
      if (!person) throw notFound();
      const role = await authorize(tx, 'view', spaceRef(person.spaceId));
      const [counts] = await tx.execute<{
        faces: number;
        photos: number;
        cover: string | null;
      }>(sql`
        select count(f.id)::int as faces, count(distinct f.asset_id)::int as photos,
          coalesce(${person.coverFaceId}::uuid,
            (select c.id from media.faces c where c.person_id = ${personId}::uuid
              order by c.locked desc, c.score * c.box_w desc limit 1)) as cover
        from media.faces f join media.assets a on a.id = f.asset_id and a.trashed_at is null
        where f.person_id = ${personId}::uuid`);
      return {
        person,
        faceCount: counts?.faces ?? 0,
        photoCount: counts?.photos ?? 0,
        coverFaceId: counts?.cover ?? null,
        canEdit: role === 'owner' || role === 'editor',
      };
    });
  }

  async #editablePerson(tx: Tx, personId: string) {
    const [person] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
    if (!person) throw notFound();
    await authorize(tx, 'edit', spaceRef(person.spaceId));
    return person;
  }

  async #editableFace(tx: Tx, faceId: string) {
    const [face] = await tx.select().from(schema.faces).where(eq(schema.faces.id, faceId));
    if (!face) throw notFound();
    await authorize(tx, 'edit', spaceRef(face.spaceId));
    return face;
  }

  /**
   * Renames or hides a person. Giving someone the name of another person in
   * the library merges them (Lightroom does the same): one name, one person.
   */
  async update(
    userId: string,
    personId: string,
    patch: {
      name?: string | null | undefined;
      hidden?: boolean | undefined;
      coverFaceId?: string | null | undefined;
    },
  ) {
    return this.#as(userId, async (tx) => {
      const person = await this.#editablePerson(tx, personId);
      const name = patch.name === undefined ? undefined : patch.name?.trim() || null;
      if (name && name.length > NAME_MAX) throw invalid('Name is too long');
      if (name) {
        const [same] = await tx
          .select({ id: schema.people.id })
          .from(schema.people)
          .where(
            and(
              eq(schema.people.spaceId, person.spaceId),
              sql`lower(${schema.people.name}) = lower(${name})`,
              sql`${schema.people.id} <> ${personId}::uuid`,
            ),
          );
        if (same) {
          await this.#merge(tx, same.id, [personId]);
          return { id: same.id, merged: true };
        }
      }
      if (patch.coverFaceId) {
        const [face] = await tx
          .select({ personId: schema.faces.personId })
          .from(schema.faces)
          .where(eq(schema.faces.id, patch.coverFaceId));
        if (face?.personId !== personId) throw invalid('That face is not this person');
      }
      await tx
        .update(schema.people)
        .set({
          ...(name !== undefined ? { name } : {}),
          ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
          ...(patch.coverFaceId !== undefined ? { coverFaceId: patch.coverFaceId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.people.id, personId));
      // Naming or confirming a person locks in what's there: regrouping never undoes it.
      if (name) {
        await tx
          .update(schema.faces)
          .set({ locked: true, assignedBy: 'user' })
          .where(eq(schema.faces.personId, personId));
      }
      return { id: personId, merged: false };
    });
  }

  /** Merges people into one: their faces move over, confirmed. */
  async merge(userId: string, targetId: string, sourceIds: string[]) {
    await this.#as(userId, async (tx) => {
      const target = await this.#editablePerson(tx, targetId);
      for (const id of sourceIds) {
        const p = await this.#editablePerson(tx, id);
        if (p.spaceId !== target.spaceId) throw invalid('People are in different libraries');
      }
      await this.#merge(
        tx,
        targetId,
        sourceIds.filter((id) => id !== targetId),
      );
    });
  }

  async #merge(tx: Tx, targetId: string, sourceIds: string[]) {
    if (!sourceIds.length) return;
    await tx
      .update(schema.faces)
      .set({ personId: targetId, assignedBy: 'user', locked: true })
      .where(inArray(schema.faces.personId, sourceIds));
    // A face moved over can't stay rejected from the person it now belongs to.
    await tx.execute(sql`
      delete from media.face_rejections r using media.faces f
      where r.face_id = f.id and f.person_id = ${targetId}::uuid and r.person_id = ${targetId}::uuid`);
    await tx.delete(schema.people).where(inArray(schema.people.id, sourceIds));
  }

  // --------------------------------------------------------------------- faces

  /** The faces in one picture, for the info panel and the viewer overlay. */
  async facesOf(userId: string, assetId: string): Promise<FaceOnPhoto[]> {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'view', { type: 'media.asset', id: assetId });
      const rows = await tx
        .select({
          id: schema.faces.id,
          x: schema.faces.boxX,
          y: schema.faces.boxY,
          w: schema.faces.boxW,
          h: schema.faces.boxH,
          personId: schema.faces.personId,
          personName: schema.people.name,
          hidden: schema.people.hidden,
          locked: schema.faces.locked,
        })
        .from(schema.faces)
        .leftJoin(schema.people, eq(schema.people.id, schema.faces.personId))
        .where(eq(schema.faces.assetId, assetId))
        .orderBy(schema.faces.boxX);
      return rows.map((r) => ({
        id: r.id,
        box: { x: r.x, y: r.y, w: r.w, h: r.h },
        personId: r.hidden ? null : r.personId,
        personName: r.hidden ? null : r.personName,
        locked: r.locked,
      }));
    });
  }

  /** A person's faces, newest pictures first (for choosing a cover or removing mistakes). */
  async facesOfPerson(userId: string, personId: string, limit = 200) {
    return this.#as(userId, async (tx) => {
      const [person] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
      if (!person) throw notFound();
      await authorize(tx, 'view', spaceRef(person.spaceId));
      return tx
        .select({ id: schema.faces.id, assetId: schema.faces.assetId, locked: schema.faces.locked })
        .from(schema.faces)
        .innerJoin(schema.assets, eq(schema.assets.id, schema.faces.assetId))
        .where(and(eq(schema.faces.personId, personId), isNull(schema.assets.trashedAt)))
        .orderBy(sql`${schema.assets.sortAt} desc`)
        .limit(Math.min(limit, 1000));
    });
  }

  /**
   * Says who a face is: an existing person, or a new name (which joins the
   * person already called that, if any). Confirmed faces never move again.
   */
  async assignFace(userId: string, faceId: string, to: { personId: string } | { name: string }) {
    return this.#as(userId, async (tx) => {
      const face = await this.#editableFace(tx, faceId);
      let personId: string;
      if ('personId' in to) {
        const person = await this.#editablePerson(tx, to.personId);
        if (person.spaceId !== face.spaceId) throw invalid('That person is in another library');
        personId = person.id;
      } else {
        const name = to.name.trim();
        if (!name || name.length > NAME_MAX) throw invalid('Enter a name');
        const [same] = await tx
          .select({ id: schema.people.id })
          .from(schema.people)
          .where(
            and(
              eq(schema.people.spaceId, face.spaceId),
              sql`lower(${schema.people.name}) = lower(${name})`,
            ),
          );
        personId =
          same?.id ??
          (await tx.insert(schema.people).values({ spaceId: face.spaceId, name }).returning())[0]!
            .id;
      }
      await tx
        .update(schema.faces)
        .set({ personId, assignedBy: 'user', locked: true })
        .where(eq(schema.faces.id, faceId));
      await tx
        .delete(schema.faceRejections)
        .where(
          and(
            eq(schema.faceRejections.faceId, faceId),
            eq(schema.faceRejections.personId, personId),
          ),
        );
      await dropEmptyPeople(tx, face.spaceId);
      return { personId };
    });
  }

  /**
   * "Not this person": takes the face out of that person for good. Grouping
   * may then place it with someone else, never back with them.
   */
  async rejectFace(userId: string, faceId: string, personId: string) {
    await this.#as(userId, async (tx) => {
      const face = await this.#editableFace(tx, faceId);
      await tx.insert(schema.faceRejections).values({ faceId, personId }).onConflictDoNothing();
      if (face.personId === personId) {
        await tx
          .update(schema.faces)
          .set({ personId: null, assignedBy: null, locked: false })
          .where(eq(schema.faces.id, faceId));
        await tx
          .update(schema.people)
          .set({ coverFaceId: null })
          .where(and(eq(schema.people.id, personId), eq(schema.people.coverFaceId, faceId)));
        await dropEmptyPeople(tx, face.spaceId);
      }
      await publishEvent(
        tx,
        'media.people.regroup@v1',
        { spaceId: face.spaceId },
        { actorId: userId },
      );
    });
  }

  /** A face, cropped from the picture's preview (square, with some margin). */
  async faceCrop(userId: string, faceId: string, size = 160) {
    const found = await this.#as(userId, async (tx) => {
      const [face] = await tx.select().from(schema.faces).where(eq(schema.faces.id, faceId));
      if (!face) throw notFound();
      await authorize(tx, 'preview', { type: 'media.asset', id: face.assetId });
      const [d] = await tx
        .select()
        .from(schema.derivatives)
        .where(
          and(
            eq(schema.derivatives.assetId, face.assetId),
            inArray(schema.derivatives.kind, ['preview', 'poster']),
          ),
        );
      if (!d) throw notFound();
      return { face, derivative: d };
    });
    const { face, derivative } = found;
    const store = await this.#pools.store(derivative.storagePool);
    const { body } = await store.get(derivative.blobKey);
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(c as Buffer);
    const image = Buffer.concat(chunks);
    const W = derivative.width ?? 0;
    const H = derivative.height ?? 0;
    // A square around the face, 1.6× its size, kept inside the picture.
    const side = Math.min(Math.round(Math.max(face.boxW * W, face.boxH * H) * 1.6), W, H);
    const cx = (face.boxX + face.boxW / 2) * W;
    const cy = (face.boxY + face.boxH / 2) * H;
    const left = Math.round(Math.min(Math.max(cx - side / 2, 0), W - side));
    const top = Math.round(Math.min(Math.max(cy - side / 2, 0), H - side));
    const out = await sharp(image)
      .extract({ left, top, width: Math.max(side, 1), height: Math.max(side, 1) })
      .resize(size, size)
      .webp({ quality: 82 })
      .toBuffer();
    return { body: out, etag: `${derivative.sha256.slice(0, 12)}-${faceId.slice(-8)}-${size}` };
  }

  // --------------------------------------------------------------- suggestions

  /** Loads a library's faces for grouping (photos in the trash don't count). */
  static async loadGroupingInput(tx: Tx, spaceId: string) {
    const faceRows = await tx.execute<{
      id: string;
      person_id: string | null;
      locked: boolean;
      embedding: string;
    }>(sql`
      select f.id, f.person_id, f.locked, f.embedding::text as embedding
      from media.faces f join media.assets a on a.id = f.asset_id
      where f.space_id = ${spaceId}::uuid and a.trashed_at is null`);
    const faces: GroupFace[] = [...faceRows].map((r) => ({
      id: r.id,
      personId: r.person_id,
      locked: r.locked,
      embedding: Float32Array.from(JSON.parse(r.embedding) as number[]),
    }));
    const people: GroupPerson[] = (
      await tx
        .select({ id: schema.people.id, name: schema.people.name, hidden: schema.people.hidden })
        .from(schema.people)
        .where(eq(schema.people.spaceId, spaceId))
    ).map((p) => ({ id: p.id, named: !!p.name, hidden: p.hidden }));
    const rejections = (
      await tx.execute<{ face_id: string; person_id: string }>(sql`
        select r.face_id, r.person_id from media.face_rejections r
        join media.faces f on f.id = r.face_id where f.space_id = ${spaceId}::uuid`)
    ).map((r) => [r.face_id, r.person_id] as [string, string]);
    return { faces, people, rejections };
  }

  /** "Is this Jordan?": faces and unnamed groups that look like someone you've named. */
  async suggestions(userId: string, spaceId: string, limit = 30): Promise<SuggestionView[]> {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', spaceRef(spaceId));
      const input = await People.loadGroupingInput(tx, spaceId);
      const found = await findSuggestions(input.faces, input.people, input.rejections, limit);
      if (!found.length) return [];
      const people = await tx
        .select({
          id: schema.people.id,
          name: schema.people.name,
          cover: schema.people.coverFaceId,
        })
        .from(schema.people)
        .where(eq(schema.people.spaceId, spaceId));
      const byId = new Map(people.map((p) => [p.id, p]));
      const faceById = new Map(input.faces.map((f) => [f.id, f]));
      const cover = (personId: string) => {
        const p = byId.get(personId);
        if (p?.cover) return p.cover;
        return (
          input.faces.find((f) => f.personId === personId && f.locked)?.id ??
          input.faces.find((f) => f.personId === personId)?.id ??
          null
        );
      };
      const assets = new Map(
        (
          await tx
            .select({ id: schema.faces.id, assetId: schema.faces.assetId })
            .from(schema.faces)
            .where(
              inArray(
                schema.faces.id,
                found
                  .filter((s) => s.kind === 'face')
                  .map((s) => s.faceId)
                  .concat(['00000000-0000-0000-0000-000000000000']),
              ),
            )
        ).map((r) => [r.id, r.assetId]),
      );
      return found
        .map((s): SuggestionView => {
          const target = byId.get(s.personId)!;
          const person = { id: target.id, name: target.name ?? '', coverFaceId: cover(target.id) };
          if (s.kind === 'face') {
            return {
              kind: 'face',
              faceId: s.faceId,
              assetId: assets.get(s.faceId) ?? '',
              person,
              score: s.score,
            };
          }
          return {
            kind: 'person',
            fromPersonId: s.fromPersonId,
            fromCoverFaceId: cover(s.fromPersonId),
            fromFaceCount: input.faces.filter((f) => f.personId === s.fromPersonId).length,
            person,
            score: s.score,
          };
        })
        .filter((s) => s.kind === 'person' || faceById.has(s.faceId));
    });
  }

  /** Answers a suggestion: yes puts them together (confirmed), no is remembered. */
  async answer(
    userId: string,
    answer:
      | { kind: 'face'; faceId: string; personId: string; same: boolean }
      | { kind: 'person'; fromPersonId: string; personId: string; same: boolean },
  ) {
    if (answer.kind === 'face') {
      if (answer.same) await this.assignFace(userId, answer.faceId, { personId: answer.personId });
      else await this.rejectFace(userId, answer.faceId, answer.personId);
      return;
    }
    if (answer.same) {
      await this.merge(userId, answer.personId, [answer.fromPersonId]);
      return;
    }
    await this.#as(userId, async (tx) => {
      const from = await this.#editablePerson(tx, answer.fromPersonId);
      await this.#editablePerson(tx, answer.personId);
      // Remember "not them" for every face in the group, so it isn't asked again.
      await tx.execute(sql`
        insert into media.face_rejections (face_id, person_id)
        select f.id, ${answer.personId}::uuid from media.faces f where f.person_id = ${from.id}::uuid
        on conflict do nothing`);
    });
  }
}

/**
 * Applies a regrouping (in the worker, as the system). Only touches faces
 * that are still unassigned, so a person's edits made meanwhile always win.
 */
export async function applyRegroup(tx: Tx, spaceId: string) {
  const input = await People.loadGroupingInput(tx, spaceId);
  const result = regroup(input.faces, input.people, input.rejections);
  for (const { faceId, personId } of result.assign) {
    await tx
      .update(schema.faces)
      .set({ personId, assignedBy: 'auto' })
      .where(and(eq(schema.faces.id, faceId), isNull(schema.faces.personId)));
  }
  for (const group of result.newPeople) {
    const [person] = await tx.insert(schema.people).values({ spaceId }).returning();
    await tx
      .update(schema.faces)
      .set({ personId: person!.id, assignedBy: 'auto' })
      .where(and(inArray(schema.faces.id, group), isNull(schema.faces.personId)));
  }
  await dropEmptyPeople(tx, spaceId);
  await tx
    .update(schema.librarySettings)
    .set({ regroupedAt: new Date() })
    .where(eq(schema.librarySettings.spaceId, spaceId));
  return {
    assigned: result.assign.length,
    newPeople: result.newPeople.length,
    faces: input.faces.length,
  };
}
