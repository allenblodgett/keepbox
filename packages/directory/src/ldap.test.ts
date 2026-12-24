import { describe, expect, it } from 'vitest';
import {
  assertFilter,
  escapeFilterValue,
  groupsOf,
  guidToString,
  normalizeDn,
  type GroupIndex,
} from './ldap.ts';

describe('search filters', () => {
  it('escapes everything that could change a filter (RFC 4515)', () => {
    expect(escapeFilterValue('*')).toBe('\\2a');
    expect(escapeFilterValue('dana)(uid=*')).toBe('dana\\29\\28uid=\\2a');
    expect(escapeFilterValue('back\\slash')).toBe('back\\5cslash');
    expect(escapeFilterValue('nul\0')).toBe('nul\\00');
    expect(escapeFilterValue('plain.name@example.com')).toBe('plain.name@example.com');
  });

  it('accepts only one parenthesised expression from administrators', () => {
    expect(assertFilter(' (objectClass=person) ')).toBe('(objectClass=person)');
    expect(() => assertFilter('objectClass=person')).toThrow();
    expect(() => assertFilter('(a=b))(c=d')).toThrow();
    expect(() => assertFilter('((a=b)')).toThrow();
  });
});

describe('nested groups', () => {
  const g = (name: string, members: string[]) =>
    [`cn=${name},ou=g`, { name, members: members.map(normalizeDn) }] as const;
  const index: GroupIndex = {
    groups: new Map([
      g('backend', ['uid=eli,ou=p']),
      g('engineering', ['uid=dana,ou=p', 'cn=backend,ou=g']),
      g('everyone', ['cn=engineering,ou=g']),
      // A loop: a ⊂ b ⊂ a.
      g('a', ['cn=b,ou=g', 'uid=eli,ou=p']),
      g('b', ['cn=a,ou=g']),
    ]),
  };

  it('finds groups at any depth, and survives loops', () => {
    expect(groupsOf(index, 'uid=eli,ou=p')).toEqual([
      'a',
      'b',
      'backend',
      'engineering',
      'everyone',
    ]);
    expect(groupsOf(index, 'UID=Dana, OU=p')).toEqual(['engineering', 'everyone']);
    expect(groupsOf(index, 'uid=nobody,ou=p')).toEqual([]);
  });
});

describe('Active Directory', () => {
  it('reads objectGUID in its mixed byte order', () => {
    const bytes = Buffer.from('78563412cdab01ef0123456789abcdef', 'hex');
    expect(guidToString(bytes)).toBe('12345678-abcd-ef01-0123-456789abcdef');
  });
});
