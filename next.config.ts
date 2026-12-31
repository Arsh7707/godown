import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Browser tests build into their own folder so they never clash with `next dev`.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // The WhatsApp simulator reads its made-up messages and media from disk at run time (a few KB).
  outputFileTracingIncludes: { "/api/**": ["./fixtures/whatsapp/**/*"] },
  // Almost every screen is per-user live data, so plain dynamic rendering is simpler than Cache Components.
  experimental: {
    // Screens already opened show again instantly from the phone's memory. They can't go
    // stay stale: KeepFresh reloads them (or offers to) once something is saved.
    staleTimes: { dynamic: 300 },
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=()" },
          // Private app: never indexed, cached or used for AI training by crawlers that honour this.
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive, nosnippet, noimageindex, noai, noimageai" },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
};

export default nextConfig;
