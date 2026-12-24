import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../test/harness.ts';

/**
 * API compatibility (ADR-0009, CLOUD-52): /api/v1 only grows. The generated
 * OpenAPI is reduced to its surface and compared with the committed snapshot.
 * Anything breaking fails; additions only need the snapshot refreshed:
 *
 *   pnpm --filter @keepbox/api api:snapshot
 */
const SNAPSHOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'openapi', 'v1-surface.json');

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  $ref?: string;
};
interface Operation {
  /** Query and path parameters, `!` marking required ones. */
  params: string[];
  /** Request body fields, `!` marking required ones. */
  body: string[];
  /** Response fields (2xx JSON, including array items and one level down), with enum values. */
  response: string[];
  tokenScope: string | null;
}
type Surface = Record<string, Operation>;

function fields(
  schema: JsonSchema | undefined,
  defs: Record<string, JsonSchema>,
  prefix = '',
  depth = 0,
): string[] {
  if (!schema || depth > 2) return [];
  if (schema.$ref) return fields(defs[schema.$ref.split('/').pop()!], defs, prefix, depth);
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return [...new Set(variants.flatMap((v) => fields(v, defs, prefix, depth)))];
  if (schema.items) return fields(schema.items, defs, `${prefix}[]`, depth);
  const out: string[] = [];
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    const key = `${prefix}${prefix ? '.' : ''}${name}`;
    out.push(key);
    const values = prop.enum ?? (prop.anyOf ?? []).flatMap((v) => v.enum ?? []);
    for (const v of values) out.push(`${key}=${String(v)}`);
    out.push(...fields(prop, defs, key, depth + 1));
  }
  return out;
}

function surfaceOf(spec: {
  paths: Record<string, Record<string, Record<string, unknown>>>;
  components?: { schemas?: Record<string, JsonSchema> };
}): Surface {
  const defs = spec.components?.schemas ?? {};
  const surface: Surface = {};
  for (const [path, ops] of Object.entries(spec.paths)) {
    if (!path.startsWith('/api/v1/')) continue;
    for (const [method, op] of Object.entries(ops)) {
      const params = (
        (op.parameters as { name: string; in: string; required?: boolean }[] | undefined) ?? []
      )
        .filter((p) => p.in === 'query' || p.in === 'path')
        .map((p) => `${p.name}${p.required ? '!' : ''}`);
      const body = (
        op.requestBody as { content?: Record<string, { schema?: JsonSchema }> } | undefined
      )?.content?.['application/json']?.schema;
      const required = new Set(body?.required ?? []);
      const bodyFields = Object.keys(body?.properties ?? {}).map(
        (f) => `${f}${required.has(f) ? '!' : ''}`,
      );
      const responses = (op.responses ?? {}) as Record<
        string,
        { content?: Record<string, { schema?: JsonSchema }> }
      >;
      const response = Object.entries(responses)
        .filter(([code]) => code.startsWith('2'))
        .flatMap(([, r]) => fields(r.content?.['application/json']?.schema, defs));
      surface[`${method.toUpperCase()} ${path}`] = {
        params: [...new Set(params)].sort(),
        body: bodyFields.sort(),
        response: [...new Set(response)].sort(),
        tokenScope: (op['x-token-scope'] as string | undefined) ?? null,
      };
    }
  }
  return Object.fromEntries(Object.entries(surface).sort(([a], [b]) => a.localeCompare(b)));
}

/** What a client relying on `before` would trip over in `after`. */
export function breakingChanges(before: Surface, after: Surface): string[] {
  const problems: string[] = [];
  for (const [op, was] of Object.entries(before)) {
    const now = after[op];
    if (!now) {
      problems.push(`${op}: removed`);
      continue;
    }
    for (const f of was.response)
      if (!now.response.includes(f)) problems.push(`${op}: response lost ${f}`);
    const wasRequired = new Set([...was.params, ...was.body].filter((p) => p.endsWith('!')));
    for (const p of [...now.params, ...now.body].filter((x) => x.endsWith('!')))
      if (!wasRequired.has(p)) problems.push(`${op}: now requires ${p.slice(0, -1)}`);
    const wasInputs = new Set([...was.params, ...was.body].map((p) => p.replace(/!$/, '')));
    for (const p of wasInputs)
      if (![...now.params, ...now.body].some((x) => x.replace(/!$/, '') === p))
        problems.push(`${op}: no longer accepts ${p}`);
  }
  return problems;
}

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

describe('API compatibility (/api/v1)', () => {
  it('only grows: nothing a client relies on is removed or newly required', () => {
    const surface = surfaceOf(h.app.swagger() as never);
    if (process.env.UPDATE_API_SNAPSHOT === '1' || !existsSync(SNAPSHOT)) {
      const before = existsSync(SNAPSHOT)
        ? (JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Surface)
        : {};
      const problems = breakingChanges(before, surface);
      // Even when refreshing, breaking changes are refused (that would need /api/v2).
      expect(problems).toEqual([]);
      mkdirSync(dirname(SNAPSHOT), { recursive: true });
      writeFileSync(SNAPSHOT, `${JSON.stringify(surface, null, 2)}\n`);
      return;
    }
    const before = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Surface;
    expect(breakingChanges(before, surface)).toEqual([]);
    // Additions are fine, but the snapshot must record them (run `pnpm --filter @keepbox/api api:snapshot`).
    expect(surface).toEqual(before);
  });

  it('spots breaking changes', () => {
    const op: Operation = {
      params: ['spaceId!'],
      body: ['name!'],
      response: ['id', 'kind', 'kind=file'],
      tokenScope: null,
    };
    expect(breakingChanges({ 'GET /x': op }, {})).toEqual(['GET /x: removed']);
    expect(
      breakingChanges({ 'GET /x': op }, { 'GET /x': { ...op, response: ['id', 'kind'] } }),
    ).toEqual(['GET /x: response lost kind=file']);
    expect(
      breakingChanges({ 'GET /x': op }, { 'GET /x': { ...op, params: ['spaceId!', 'q!'] } }),
    ).toEqual(['GET /x: now requires q']);
    expect(
      breakingChanges(
        { 'GET /x': op },
        { 'GET /x': { ...op, body: ['name!', 'extra'], response: [...op.response, 'more'] } },
      ),
    ).toEqual([]);
  });
});
