// The one-line comment the staging workflow leaves on a commit and the factory reads.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const KINDS = new Set(["update", "build", "none"]);
const REASON_MAX = 300;
const LINE = /<!-- factory-release (\{.*?\}) -->/;

function clean(result) {
  const out = { kind: result.kind, ok: result.ok };
  if (typeof result.preview === "string") out.preview = result.preview;
  if (typeof result.reason === "string") out.reason = result.reason.slice(0, REASON_MAX);
  if (typeof result.fingerprint === "string") out.fingerprint = result.fingerprint;
  return out;
}

export function releaseMarker(result) {
  // JSON.stringify escapes newlines; escaping < and > keeps "-->" out of the text.
  const json = JSON.stringify(clean(result)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `<!-- factory-release ${json} -->`;
}

export function parseReleaseMarker(text) {
  const match = LINE.exec(text);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  if (!KINDS.has(data.kind) || typeof data.ok !== "boolean") return null;
  for (const key of ["preview", "reason", "fingerprint"]) {
    if (data[key] !== undefined && typeof data[key] !== "string") return null;
  }
  return clean(data);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [json] = process.argv.slice(2);
  if (!json) {
    console.error("usage: release-marker.mjs '<json result>'");
    process.exit(2);
  }
  console.log(releaseMarker(JSON.parse(json)));
}
