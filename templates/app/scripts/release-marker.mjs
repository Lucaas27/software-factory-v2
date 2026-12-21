// The one-line comment the staging workflow leaves on a commit and the factory reads.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const KINDS = new Set(["update", "build", "none"]);
// The phone steps still to do when staging released the web app and the API without the phone.
const WAITING = new Set(["app_store_connect_key", "expo_project"]);
const REASON_MAX = 300;
const PREVIEW_MAX = 500;
const FINGERPRINT_MAX = 128;
// [^\n\r] rather than "." so U+2028 and U+2029 do not stop the match.
const LINE = /<!-- factory-release (\{[^\n\r]*?\}) -->/g;

function validPreview(value) {
  if (typeof value !== "string" || value.length > PREVIEW_MAX) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// Returns the cleaned result, or a message saying what is wrong.
function check(result) {
  if (result === null || typeof result !== "object") return "result must be an object";
  if (!KINDS.has(result.kind)) return "unknown kind";
  if (typeof result.ok !== "boolean") return "ok must be a boolean";
  const out = { kind: result.kind, ok: result.ok };
  if (result.preview !== undefined) {
    if (!validPreview(result.preview)) return "preview must be an https URL of at most 500 characters";
    out.preview = result.preview;
  }
  // The phone app as a web page on staging, for looking at before the phone build exists.
  if (result.phonePreview !== undefined) {
    if (!validPreview(result.phonePreview)) return "phonePreview must be an https URL of at most 500 characters";
    out.phonePreview = result.phonePreview;
  }
  if (result.reason !== undefined) {
    if (typeof result.reason !== "string") return "reason must be a string";
    out.reason = result.reason.slice(0, REASON_MAX);
  }
  if (result.fingerprint !== undefined) {
    if (typeof result.fingerprint !== "string" || result.fingerprint.length > FINGERPRINT_MAX) {
      return "fingerprint must be a string of at most 128 characters";
    }
    out.fingerprint = result.fingerprint;
  }
  if (result.waiting !== undefined) {
    if (!Array.isArray(result.waiting) || result.waiting.length > WAITING.size) return "waiting must be a short list";
    if (!result.waiting.every((step) => WAITING.has(step))) return "unknown waiting step";
    out.waiting = [...result.waiting];
  }
  return out;
}

export function releaseMarker(result) {
  const out = check(result);
  if (typeof out === "string") throw new Error(`invalid release result: ${out}`);
  // JSON.stringify escapes newlines; the rest keeps "-->" and line separators out of the text.
  const json = JSON.stringify(out)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!-- factory-release ${json} -->`;
}

// The last marker wins, so a comment quoting an older one cannot override it.
export function parseReleaseMarker(text) {
  const matches = [...text.matchAll(LINE)];
  const last = matches.at(-1);
  if (!last) return null;
  let data;
  try {
    data = JSON.parse(last[1]);
  } catch {
    return null;
  }
  const out = check(data);
  return typeof out === "string" ? null : out;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [json] = process.argv.slice(2);
  if (!json) {
    console.error("usage: release-marker.mjs '<json result>'");
    process.exit(2);
  }
  console.log(releaseMarker(JSON.parse(json)));
}
