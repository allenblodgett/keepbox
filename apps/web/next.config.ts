import type { NextConfig } from 'next';

const apiUrl = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';
const dev = process.env.NODE_ENV !== 'production';

/**
 * Content Security Policy, report-only for now: browsers log what it would
 * block (devtools console) without blocking it. Make it enforcing once a
 * release has run clean. Next's own bootstrap scripts are inline, hence
 * 'unsafe-inline' until we move to nonces. The office editor and extensions
 * are framed from origins an admin sets at run time, so frames and the
 * office editor's token form allow any https origin (plus the local office
 * server in development). Page images may point at any https host (Tiptap
 * image nodes).
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${dev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  // pdf.js runs its worker from /_next/static; blob: covers its fallback.
  "worker-src 'self' blob:",
  `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
  `frame-src 'self' https:${dev ? ' http://127.0.0.1:* http://localhost:*' : ''}`,
  `form-action 'self' https:${dev ? ' http://127.0.0.1:* http://localhost:*' : ''}`,
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Keepbox frames the office server and extensions; nothing frames Keepbox.
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()',
  },
  { key: 'Content-Security-Policy-Report-Only', value: csp },
];

const config: NextConfig = {
  output: 'standalone',
  // The floating dev badge covers the sidebar's account button.
  devIndicators: false,
  transpilePackages: ['@keepbox/contracts'],
  poweredByHeader: false,
  // Pages only: in production the reverse proxy sends API paths straight to the
  // API, which sets its own headers. HSTS is the reverse proxy's job (HTTPS only).
  headers() {
    return Promise.resolve([
      // Not Next's dev-only manifests: one is served as JSON from a .js path,
      // which nosniff would turn into a console error.
      {
        source: '/((?!api/|\\.well-known/|mcp|_next/static/development/).*)',
        headers: securityHeaders,
      },
      // Share links carry their token in the path: never send it on.
      { source: '/s/:path*', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] },
    ]);
  },
  // In development the web server proxies API paths so the browser sees one
  // origin. In production the reverse proxy routes these paths (ADR-0004, ADR-0011).
  rewrites() {
    return Promise.resolve([
      { source: '/api/:path*', destination: `${apiUrl}/api/:path*` },
      { source: '/.well-known/:path*', destination: `${apiUrl}/.well-known/:path*` },
      // The MCP server for AI assistants (CLOUD-54).
      { source: '/mcp', destination: `${apiUrl}/mcp` },
    ]);
  },
};

export default config;
