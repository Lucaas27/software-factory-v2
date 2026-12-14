// The factory's own certificate authority. The proxy opens encrypted traffic only for the hosts of protected secrets,
// with a certificate signed here; jobs are told to trust it. Its key stays in the data folder, which no agent can read.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import { promisify } from "node:util";

const run = promisify(execFile);
const newKey = ["-newkey", "rsa:2048", "-nodes"];
const contexts = new Map<string, { signed: number; context: Promise<SecureContext> }>();
// Well inside the 90 days a certificate lasts: the gateway can run for longer than that.
const resignAfterMs = 60 * 24 * 60 * 60 * 1000;

/** Makes the authority once. Both files appear together, or not at all. */
export function ensureAuthority(directory: string): void {
  const certificate = join(directory, "ca.pem");

  if (existsSync(certificate)) {
    return;
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(directory, "new-"));

  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        ...newKey,
        "-days",
        "3650",
        "-subj",
        "/CN=Software factory",
        "-keyout",
        join(work, "ca.key"),
        "-out",
        join(work, "ca.pem"),
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      { stdio: "ignore" },
    );
    execFileSync("chmod", ["600", join(work, "ca.key")]);
    renameSync(join(work, "ca.key"), join(directory, "ca.key"));
    renameSync(join(work, "ca.pem"), certificate);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function authorityCertificate(directory: string): string | null {
  const certificate = join(directory, "ca.pem");

  return existsSync(certificate) ? readFileSync(certificate, "utf8") : null;
}

async function sign(directory: string, host: string): Promise<SecureContext> {
  const work = mkdtempSync(join(directory, "leaf-"));

  try {
    const [key, request, extensions, certificate] = ["key", "csr", "ext", "pem"].map((end) =>
      join(work, `leaf.${end}`),
    );
    await run("openssl", ["req", ...newKey, "-subj", "/CN=factory proxy", "-keyout", key!, "-out", request!]);
    writeFileSync(
      extensions!,
      `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\n`,
    );
    await run("openssl", [
      "x509",
      "-req",
      "-days",
      "90",
      "-in",
      request!,
      "-CA",
      join(directory, "ca.pem"),
      "-CAkey",
      join(directory, "ca.key"),
      "-set_serial",
      `0x${Date.now().toString(16)}${process.pid.toString(16)}`,
      "-extfile",
      extensions!,
      "-out",
      certificate!,
    ]);

    return createSecureContext({ key: readFileSync(key!), cert: readFileSync(certificate!) });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A certificate for `host`, signed by the authority and kept in memory while it is fresh. */
export function contextFor(directory: string, host: string, now = Date.now()): Promise<SecureContext> {
  const id = `${directory}\n${host}`;
  let entry = contexts.get(id);

  if (!entry || now - entry.signed >= resignAfterMs) {
    entry = { signed: now, context: sign(directory, host) };
    contexts.set(id, entry);
    entry.context.catch(() => contexts.delete(id));
  }

  return entry.context;
}
