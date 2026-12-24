'use client';

import { ChevronRight, LayoutGrid } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api } from '../../../../lib/api';
import { formatSize } from '../../files/format';

interface AdminSpace {
  id: string;
  name: string;
  owners: string[];
  members: number;
  usedBytes: number;
  quotaBytes: number | null;
  storagePool: string | null;
}

/** Admin → Team spaces (CLOUD-42): every team space, including ones you're not in. */
export function SpacesAdmin() {
  const [spaces, setSpaces] = useState<AdminSpace[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<AdminSpace[]>('/admin/spaces').then(setSpaces, (err: Error) => setError(err.message));
  }, []);

  return (
    <main className="explorer admin-page">
      <div className="explorer-header">
        <h1 className="page-title">Team spaces</h1>
        <p className="meta" style={{ margin: 0 }}>
          Every team space on this installation. Open one to change its members, limits or storage.
          Anyone can create a team space from the sidebar.
        </p>
      </div>
      <ErrorAlert message={error} />
      {spaces === null ? (
        <p className="meta">Loading…</p>
      ) : spaces.length === 0 ? (
        <div className="empty-state">
          <LayoutGrid size={48} strokeWidth={1.3} />
          <h2>No team spaces yet</h2>
          <p className="meta">Use the + next to “Team spaces” in the sidebar to create one.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="space-table">
            <thead>
              <tr>
                <th scope="col">Space</th>
                <th scope="col">Owners</th>
                <th scope="col">Members</th>
                <th scope="col">Storage</th>
                <th scope="col">
                  <span className="sr-only">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {spaces.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link href={`/spaces/${s.id}`} className="row-link">
                      {s.name}
                    </Link>
                  </td>
                  <td className="meta">{s.owners.join(', ') || '—'}</td>
                  <td className="meta">{s.members}</td>
                  <td className="meta">
                    {formatSize(s.usedBytes)}
                    {s.quotaBytes !== null && <> of {formatSize(s.quotaBytes)}</>}
                  </td>
                  <td>
                    <Link
                      href={`/spaces/${s.id}`}
                      className="icon-btn"
                      aria-label={`Open ${s.name} settings`}
                    >
                      <ChevronRight size={18} />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
