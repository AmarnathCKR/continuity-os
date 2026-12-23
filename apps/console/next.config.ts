import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

const config: NextConfig = {
  // Addresses hold correlation IDs, which are application data. `next dev` would print every one.
  logging: false,
  poweredByHeader: false,
  reactStrictMode: true,
  // Source maps would publish server-side paths and code comments.
  productionBrowserSourceMaps: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // Under no-referrer, browsers send "Origin: null" with a form post, which the console server's
      // exact Origin check refuses. This page posts the invitation token in a form, so it sends
      // referrers to this origin only; the redirect onward to sign-in sends none.
      {
        source: "/invitations/accept",
        headers: [{ key: "Referrer-Policy", value: "same-origin" }],
      },
      // src/proxy.ts sets the page policy and skips these routes, which return data or script-free
      // pages. This covers what they do not render themselves, such as Next.js's not-found page.
      {
        source: "/(api|auth)/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "default-src 'none'; frame-ancestors 'none'",
          },
        ],
      },
    ];
  },
};

export default config;
