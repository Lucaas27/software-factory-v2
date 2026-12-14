import { mkdtempSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer } from "node:tls";
import { expect, test } from "vitest";
import { authorityCertificate, contextFor, ensureAuthority } from "../src/gateway/authority.ts";

test("signs a certificate that the authority's certificate verifies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-authority-"));

  try {
    expect(authorityCertificate(dir)).toBeNull();
    ensureAuthority(dir);
    const certificate = authorityCertificate(dir)!;
    ensureAuthority(dir);
    expect(authorityCertificate(dir)).toBe(certificate);
    expect(statSync(join(dir, "ca.key")).mode & 0o777).toBe(0o600);

    const secureContext = await contextFor(dir, "api.cloudflare.com");
    const server = createServer({ SNICallback: (_name, done) => done(null, secureContext) }, (socket) => socket.end());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const authorized = await new Promise<boolean>((done, fail) => {
      const socket = connect(
        {
          port: (server.address() as AddressInfo).port,
          host: "127.0.0.1",
          servername: "api.cloudflare.com",
          ca: certificate,
        },
        () => {
          done(socket.authorized);
          socket.destroy();
        },
      );
      socket.on("error", fail);
    });
    server.close();
    expect(authorized).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a certificate is signed again well before it runs out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-authority-"));
  const day = 24 * 60 * 60 * 1000;

  try {
    ensureAuthority(dir);
    const start = Date.now();
    const first = await contextFor(dir, "api.supabase.com", start);

    expect(await contextFor(dir, "api.supabase.com", start + 59 * day)).toBe(first);
    expect(await contextFor(dir, "api.supabase.com", start + 61 * day)).not.toBe(first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
