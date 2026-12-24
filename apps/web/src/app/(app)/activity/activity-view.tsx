'use client';

import { useEffect, useState } from 'react';
import { ActivityList } from '../../../components/activity';
import { api } from '../../../lib/api';

type Who = 'all' | 'me' | 'others';
type Kind = 'all' | 'changes' | 'sharing' | 'comments';

const WHO: [Who, string][] = [
  ['all', 'Everyone'],
  ['me', 'By you'],
  ['others', 'By others'],
];
const KINDS: [Kind, string][] = [
  ['all', 'All activity'],
  ['changes', 'File changes'],
  ['sharing', 'Sharing'],
  ['comments', 'Comments'],
];

/** Activity (CLOUD-49): what happened in your files and in what's shared with you. */
export function ActivityView() {
  const [who, setWho] = useState<Who>('all');
  const [kind, setKind] = useState<Kind>('all');
  const [spaces, setSpaces] = useState<string[]>([]);

  useEffect(() => {
    api<{ id: string }[]>('/spaces').then(
      (s) => setSpaces(s.map((x) => x.id)),
      () => {},
    );
  }, []);

  return (
    <main className="content activity-page">
      <div className="header-row">
        <h1>Activity</h1>
      </div>
      <div className="activity-filters">
        <div className="segmented" role="radiogroup" aria-label="Whose activity">
          {WHO.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={who === value}
              onClick={() => setWho(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          className="select"
          aria-label="Kind of activity"
          value={kind}
          onChange={(e) => setKind(e.target.value as Kind)}
        >
          {KINDS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <ActivityList who={who} kind={kind} topics={spaces.map((id) => `activity:${id}`)} />
    </main>
  );
}
