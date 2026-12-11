import type { NextConfig } from "next";

const API_URL = process.env.API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4000}`;
const dev = process.env.NODE_ENV !== "production";
// The proxy buffers request bodies and silently truncates them past this size,
// so it must exceed the API's own upload limit (which then answers with a clean 413).
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 25);

// Defence in depth for rendering model output: even if markup slipped through
// the answer renderer, the browser may not load remote images/scripts or fetch() elsewhere.
// Limits, stated honestly: script-src allows 'unsafe-inline' because "/" is prerendered
// static HTML and Next's inline bootstrap scripts can only carry a nonce on dynamically
// rendered pages. So the CSP does NOT stop injected inline script; the primary defence
// is the answer renderer (no raw HTML, links or images; pinned by Answer.test.tsx).
// Closing that gap means rendering "/" dynamically and adding a per-request nonce in proxy.ts.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? " ws: wss:" : ""}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  experimental: {
    proxyClientMaxBodySize: `${MAX_UPLOAD_MB + 2}mb`,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // Same-origin API: the browser only ever talks to this server, so the
  // session cookie is first-party and no CORS is needed.
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
