import { fileURLToPath } from "node:url";

export default {
  poweredByHeader: false,
  compress: false,
  turbopack: {
    root: fileURLToPath(new URL(".", import.meta.url)),
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          // Not "no-referrer": with it browsers send "Origin: null" on same-origin form posts, so the sign-in
          // origin check would refuse every real click. "same-origin" sends no referrer to other sites.
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
        ],
      },
    ];
  },
};
