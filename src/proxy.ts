import { randomBytes } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";
import { designPagePolicy } from "./server/admin/designs.ts";
import { readServerAuthConfig } from "./server/auth/config.ts";

export function proxy(request: NextRequest) {
  // An agent's design page must keep its sandbox whichever policy header the browser ends up seeing.
  if (request.nextUrl.pathname.startsWith("/design/")) {
    const response = NextResponse.next();
    response.headers.set("Content-Security-Policy", designPagePolicy);
    return response;
  }

  const nonce = randomBytes(16).toString("base64");
  const isDevelopment = process.env.NODE_ENV === "development";
  const origins = new Set(["https://github.com"]);
  let local = false;

  try {
    const { auth } = readServerAuthConfig(process.env);
    local = auth.local === true || !auth.publicOrigin.startsWith("https:");

    if (auth.oidc) {
      origins.add(new URL(auth.oidc.issuer).origin);

      for (const origin of auth.oidc.additionalEndpointOrigins ?? []) {
        origins.add(new URL(origin).origin);
      }
    }
  } catch {
    console.error("Authentication configuration is unavailable");
    return NextResponse.json(
      { error: "Authentication unavailable" },
      {
        status: 503,
        headers: {
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        },
      },
    );
  }

  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'`,
    `connect-src 'self'${isDevelopment ? " ws: wss:" : ""}`,
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ${[...origins].join(" ")}`,
    "frame-ancestors 'none'",
    // A plain http origin (local mode, or TLS handled further out) must not have its requests upgraded to https.
    ...(!isDevelopment && !local ? ["upgrade-insecure-requests"] : []),
  ];
  const policy = directives.join("; ");
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  // Read by the page so that dialogs' scroll lock can add its small style element under this policy.
  headers.set("x-nonce", nonce);

  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
