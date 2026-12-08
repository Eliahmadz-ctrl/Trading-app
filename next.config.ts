import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Standalone output keeps the Docker image small and lets any host run the
  // server with `node server.js`.
  output: "standalone",
  poweredByHeader: false,
  serverExternalPackages: ["ws", "pg", "@electric-sql/pglite"],
  // Preview/proxy hosts are not on Next's allowlist, which blocks HMR and dev
  // assets when the app is opened through a tunnel or sandbox preview URL.
  allowedDevOrigins: [
    "*.e2b.app",
    "*.arena.ai",
    "*.vercel.app",
    "localhost",
    "127.0.0.1",
  ],
  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, max-age=0" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
    ];
  },
};

export default nextConfig;
