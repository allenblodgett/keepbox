import { createServer, type Server, type ServerResponse } from 'node:http';

/**
 * Minimal liveness/readiness endpoint so orchestrators can supervise workers
 * (ADR-0011). Workers serve no user traffic. `/queues` exposes job counts for
 * observability (ADR-0006).
 */
export function createHealthServer(
  checks: Record<string, () => Promise<unknown>>,
  stats?: () => Promise<unknown>,
): Server {
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  return createServer((req, res) => {
    void (async () => {
      if (req.url === '/healthz') return json(res, 200, { status: 'ok' });
      if (req.url === '/readyz') {
        const results = await Promise.all(
          Object.entries(checks).map(([name, check]) =>
            check().then(
              () => [name, 'ok'] as const,
              () => [name, 'failing'] as const,
            ),
          ),
        );
        const ready = results.every(([, state]) => state === 'ok');
        return json(res, ready ? 200 : 503, {
          status: ready ? 'ready' : 'not_ready',
          checks: Object.fromEntries(results),
        });
      }
      if (req.url === '/queues' && stats) {
        try {
          return json(res, 200, await stats());
        } catch {
          return json(res, 503, { error: 'queue backend unavailable' });
        }
      }
      res.writeHead(404).end();
    })();
  });
}
