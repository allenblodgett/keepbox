'use client';

import { Check, Copy, KeyRound } from 'lucide-react';
import { useState } from 'react';

/** A secret shown exactly once (temporary passwords), with copy and a plain warning. */
export function OneTimeSecret({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="link-created" role="status">
      <KeyRound size={18} />
      <input
        type="text"
        readOnly
        value={value}
        aria-label={label}
        onFocus={(e) => e.currentTarget.select()}
      />
      <button
        type="button"
        className="button secondary"
        onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true))}
      >
        {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? 'Copied' : 'Copy'}
      </button>
      <p className="meta" style={{ gridColumn: '1 / -1', margin: 0 }}>
        {note}
      </p>
    </div>
  );
}
