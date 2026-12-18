// Checks that a fresh release answers: the API's /health must say {"ok":true} and each page must return 200.
// Every URL is tried up to 5 times, 10 seconds apart. Prints only the address and a fixed word, never a body.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function answers(fetcher, url, wantsHealth) {
  try {
    const response = await fetcher(url);
    if (response.status !== 200) return false;
    if (!wantsHealth) return true;
    return JSON.parse(await response.text())?.ok === true;
  } catch {
    // A network error, a timeout or a body that is not JSON all count as "not answering".
    return false;
  }
}

async function tryUrl({ fetcher, url, wantsHealth, tries, delayMs, sleep }) {
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    if (await answers(fetcher, url, wantsHealth)) return true;
    if (attempt < tries) await sleep(delayMs);
  }
  return false;
}

export async function liveCheck({
  health,
  pages = [],
  fetcher = (url) => fetch(url, { signal: AbortSignal.timeout(10000), redirect: "manual" }),
  tries = 5,
  delayMs = 10000,
  sleep = sleepFor,
}) {
  const failed = [];
  for (const [url, wantsHealth] of [[health, true], ...pages.map((page) => [page, false])]) {
    if (!(await tryUrl({ fetcher, url, wantsHealth, tries, delayMs, sleep }))) failed.push(url);
  }
  return { ok: failed.length === 0, failed };
}

const SAFE_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/-]*$/;

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [health, ...pages] = process.argv.slice(2);
  if (!health || ![health, ...pages].every((url) => SAFE_URL.test(url))) {
    console.error("usage: live-check.mjs <https://api/health> [<https://page/> ...]");
    process.exit(2);
  }
  const result = await liveCheck({ health, pages });
  for (const url of [health, ...pages]) console.log(`${result.failed.includes(url) ? "FAIL" : "ok  "} ${url}`);
  process.exit(result.ok ? 0 : 1);
}
