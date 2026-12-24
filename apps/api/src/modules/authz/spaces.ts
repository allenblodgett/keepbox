import { schema, type Tx } from '@keepbox/db';

/**
 * Every user gets exactly one personal space with themselves as the only
 * member, which is what makes their content private by default (ADR-0013).
 * Must run in system context.
 */
export async function createPersonalSpace(tx: Tx, userId: string, displayName: string) {
  const [space] = await tx
    .insert(schema.spaces)
    .values({ kind: 'personal', name: `${displayName}'s files`, ownerUserId: userId })
    .returning({ id: schema.spaces.id });
  await tx
    .insert(schema.spaceMembers)
    .values({ spaceId: space!.id, principalType: 'user', principalId: userId, role: 'owner' });
  return space!.id;
}
