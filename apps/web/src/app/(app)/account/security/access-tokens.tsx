'use client';

import { useCallback, useEffect, useState } from 'react';
import { CreateTokenForm, TokenList, type TokenInfo } from '../../../../components/access-tokens';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { useCurrentUser } from '../../../../lib/current-user';

/** Account → Security → Access tokens (CLOUD-52). */
export function AccessTokens() {
  const me = useCurrentUser();
  const toast = useToast();
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () => api<TokenInfo[]>('/auth/tokens').then(setTokens, (err: Error) => setError(err.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="section" aria-labelledby="tokens-heading">
      <h2 id="tokens-heading">Access tokens</h2>
      <p className="meta">
        For scripts and integrations using the Keepbox API. Each token can only do what you allow,
        and only what you can do yourself.
      </p>
      <ErrorAlert message={error} />
      {tokens && (
        <TokenList
          tokens={tokens}
          onRevoke={(t) =>
            void api(`/auth/tokens/${t.id}`, { method: 'DELETE' }).then(
              () => {
                toast.show(`Revoked “${t.name}”`);
                void load();
              },
              (err: Error) => setError(err.message),
            )
          }
        />
      )}
      {creating ? (
        <CreateTokenForm
          endpoint="/auth/tokens"
          allowAdmin={me?.isAdmin ?? false}
          allowNoExpiry={false}
          onCreated={() => void load()}
          onCancel={() => setCreating(false)}
        />
      ) : (
        <button type="button" className="button secondary" onClick={() => setCreating(true)}>
          Create a token
        </button>
      )}
    </section>
  );
}
