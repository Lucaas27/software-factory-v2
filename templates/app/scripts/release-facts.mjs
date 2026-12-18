// Reads the few facts the release workflow needs out of Wrangler and EAS output. Each reader refuses what it does not
// recognise, so the workflow stops with a fixed sentence instead of guessing.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOOKMARK = /^[A-Za-z0-9-]{1,128}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function parse(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Could not read the ${what}.`);
  }
}

// The bookmark is the database as it is now; its time is the one Wrangler gives, else the time it was asked.
export function restorePoint(text, askedAt) {
  const data = parse(text, "restore point");
  if (!ISO_TIME.test(askedAt) || Number.isNaN(Date.parse(askedAt)))
    throw new Error("Could not read the restore point time.");
  if (data === null || typeof data !== "object" || typeof data.bookmark !== "string" || !BOOKMARK.test(data.bookmark)) {
    throw new Error("Could not read the restore point.");
  }
  const given = [data.created_at, data.timestamp, data.time].find(
    (value) => typeof value === "string" && ISO_TIME.test(value),
  );
  return { bookmark: data.bookmark, at: given ?? askedAt };
}

// Output of `wrangler deployments list --json`. Empty text means the Worker has never been deployed.
export function previousVersion(text) {
  const list = parse(text, "Worker version list");
  if (!Array.isArray(list)) throw new Error("Could not read the Worker version list.");
  if (list.length === 0) return "";
  const dated = list.map((entry) => ({ entry, time: Date.parse(entry?.created_on) }));
  if (dated.some((item) => Number.isNaN(item.time))) throw new Error("Could not read the Worker version list.");
  const newest = dated.reduce((a, b) => (b.time >= a.time ? b : a)).entry;
  const full = Array.isArray(newest.versions) ? newest.versions.filter((v) => v?.percentage === 100) : [];
  if (full.length !== 1 || newest.versions.length !== 1 || !UUID.test(full[0].version_id ?? "")) {
    throw new Error("Could not read the Worker version.");
  }
  return full[0].version_id;
}

// Output of `eas update:list --json`: the first update with a group is the newest. An empty page means none.
export function findUpdateGroup(text) {
  const data = parse(text, "update group");
  let sawEmpty = false;
  let found = "";
  const visit = (node, key) => {
    if (found) return;
    if (Array.isArray(node)) {
      if (node.length === 0 && (key === undefined || key === "currentPage" || key === "updates")) sawEmpty = true;
      for (const item of node) visit(item, undefined);
    } else if (node !== null && typeof node === "object") {
      if (typeof node.group === "string") {
        if (!UUID.test(node.group)) throw new Error("Could not read the update group.");
        found = node.group;
        return;
      }
      for (const [k, value] of Object.entries(node)) visit(value, k);
    }
  };
  visit(data, undefined);
  if (found) return found;
  if (sawEmpty) return "";
  throw new Error("Could not read the update group.");
}

// The address Wrangler prints for this Worker, or "" when it is not there.
export function workerUrl(log, workerName) {
  const escaped = workerName.replace(/[^A-Za-z0-9-]/g, "");
  const match = log.match(new RegExp(`https://${escaped}\\.[A-Za-z0-9-]+\\.workers\\.dev(?![A-Za-z0-9.-])`));
  return match ? match[0] : "";
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    const input = await readStdin();
    if (command === "restore-point") {
      const point = restorePoint(input, rest[0] ?? "");
      console.log(`${point.bookmark} ${point.at}`);
    } else if (command === "previous-version") {
      console.log(previousVersion(input));
    } else if (command === "update-group") {
      console.log(findUpdateGroup(input));
    } else if (command === "worker-url") {
      console.log(workerUrl(input, rest[0] ?? ""));
    } else {
      console.error(
        "usage: release-facts.mjs restore-point <time> | previous-version | update-group | worker-url <name>",
      );
      process.exit(2);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
