// The one-line comment the production workflows leave on a commit and the factory reads.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const STEPS = new Set(["setup", "release", "restore", "store"]);
// Where the App Store review stands, as store-review.yml reports it.
const STORE_STATES = new Set(["waiting_for_build", "submitted", "in_review", "approved", "rejected", "cancelled"]);
const APP_ID = /^\d{1,20}$/;
const KINDS = new Set(["update", "build", "none"]);
const REASON_MAX = 300;
const FINGERPRINT_MAX = 128;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const BOOKMARK = /^[A-Za-z0-9-]{1,128}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
// Public https addresses only: no path, port or trailing slash.
const ADDRESS = /^https:\/\/[a-z0-9.-]{1,200}$/;
const DATABASE_ID = /^[0-9a-f-]{36}$/;
// [^\n\r] rather than "." so U+2028 and U+2029 do not stop the match.
const LINE = /<!-- factory-production (\{[^\n\r]*?\}) -->/g;

// Returns the cleaned result, or a message saying what is wrong.
function check(result) {
  if (result === null || typeof result !== "object") return "result must be an object";
  if (!STEPS.has(result.step)) return "unknown step";
  if (typeof result.ok !== "boolean") return "ok must be a boolean";
  const out = { step: result.step, ok: result.ok };
  if (result.version !== undefined) {
    if (typeof result.version !== "string" || !VERSION.test(result.version)) return "version must look like 1.2.3";
    out.version = result.version;
  }
  if (result.state !== undefined) {
    if (!STORE_STATES.has(result.state)) return "unknown state";
    out.state = result.state;
  }
  if (result.appId !== undefined) {
    if (typeof result.appId !== "string" || !APP_ID.test(result.appId)) return "appId must be digits";
    out.appId = result.appId;
  }
  if (result.kind !== undefined) {
    if (!KINDS.has(result.kind)) return "unknown kind";
    out.kind = result.kind;
  }
  if (result.rolledBack !== undefined) {
    if (typeof result.rolledBack !== "boolean") return "rolledBack must be a boolean";
    out.rolledBack = result.rolledBack;
  }
  if (result.deployed !== undefined) {
    if (typeof result.deployed !== "boolean") return "deployed must be a boolean";
    out.deployed = result.deployed;
  }
  if (result.bookmark !== undefined) {
    if (typeof result.bookmark !== "string" || !BOOKMARK.test(result.bookmark)) return "bookmark is not valid";
    out.bookmark = result.bookmark;
  }
  if (result.bookmarkAt !== undefined) {
    if (
      typeof result.bookmarkAt !== "string" ||
      !ISO_TIME.test(result.bookmarkAt) ||
      Number.isNaN(Date.parse(result.bookmarkAt))
    ) {
      return "bookmarkAt must be an ISO time";
    }
    out.bookmarkAt = result.bookmarkAt;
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
  // Unlike the fields above, a bad address or database id is left out rather than failing the marker, so a problem
  // with one of them can never hide the result of a release.
  for (const key of ["apiUrl", "webUrl"]) {
    if (typeof result[key] === "string" && ADDRESS.test(result[key])) out[key] = result[key];
  }
  if (typeof result.databaseId === "string" && DATABASE_ID.test(result.databaseId)) out.databaseId = result.databaseId;
  return out;
}

export function productionMarker(result) {
  const out = check(result);
  if (typeof out === "string") throw new Error(`invalid production result: ${out}`);
  // JSON.stringify escapes newlines; the rest keeps "-->" and line separators out of the text.
  const json = JSON.stringify(out)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!-- factory-production ${json} -->`;
}

// The last marker wins, so a comment quoting an older one cannot override it.
export function parseProductionMarker(text) {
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
    console.error("usage: production-marker.mjs '<json result>'");
    process.exit(2);
  }
  try {
    console.log(productionMarker(JSON.parse(json)));
  } catch (error) {
    console.error(error instanceof SyntaxError ? "usage: production-marker.mjs '<json result>'" : error.message);
    process.exit(error instanceof SyntaxError ? 2 : 1);
  }
}
