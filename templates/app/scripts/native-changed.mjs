// Decides whether a merge needs a store build or only an over-the-air update.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A missing previous fingerprint means nothing was built before, so build.
export function decideRelease({ previous, current }) {
  return previous != null && previous === current ? "update" : "build";
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [previous, current] = process.argv.slice(2);
  if (!current) {
    console.error("usage: native-changed.mjs <previous or ''> <current>");
    process.exit(2);
  }
  console.log(decideRelease({ previous: previous || null, current }));
}
