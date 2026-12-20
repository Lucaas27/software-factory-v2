// Keeps the App Store listing (apps/mobile/store.config.json) valid and free of personal details.
// The launch workflow adds the privacy and support addresses, contact details and demo sign-in to a
// temporary copy at push time, so none of those may ever be committed here.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const REVIEWER_EMAIL = "app-review@example.com";
const SHOT_WIDTH = 1290;
const SHOT_HEIGHT = 2796;
const FORBIDDEN_REVIEW = ["firstName", "lastName", "phone", "email", "demoUsername", "demoPassword"];
const FORBIDDEN_INFO = ["privacyPolicyUrl", "supportUrl"];

// Reads the size from the PNG header: 8 signature bytes, then width and height at bytes 16 to 23.
export function readPngSize(bytes) {
  if (bytes.length < 24 || !SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    throw new Error("not a PNG file");
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function* strings(value) {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* strings(item);
  else if (value && typeof value === "object") {
    // Keys count too: a key like "me@mail.test" is as personal as a value.
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* strings(item);
    }
  }
}

const defaultReadImageSize = (path) => readPngSize(readFileSync(path));

// Returns the problems in plain words; an empty list means the file is fine. Screenshot paths are
// relative to apps/mobile, which is `baseDir`.
export function checkStore(config, readImageSize = defaultReadImageSize, baseDir = ".") {
  const problems = [];
  const apple = config?.apple ?? {};
  const info = apple.info?.["en-GB"] ?? apple.info?.["en-US"] ?? {};

  const keywords = Array.isArray(info.keywords) ? info.keywords.join(",") : (info.keywords ?? "");
  if (keywords.length > 100) problems.push("The keywords are over 100 characters, counting the commas.");
  if (typeof info.description === "string" && info.description.length > 4000) {
    problems.push("The description is over 4000 characters.");
  }

  const rawShots = info.screenshots?.APP_IPHONE_67 ?? [];
  const listIsValid = Array.isArray(rawShots);
  if (!listIsValid) problems.push("The screenshots must be a list.");
  const shots = listIsValid ? rawShots : [];

  // The factory renders the display name (up to 100 characters) into the starting title, so the
  // 30-character limit applies only once the listing is prepared, which is when screenshots exist.
  if (shots.length > 0) {
    if (typeof info.title === "string" && info.title.length > 30) problems.push("The title is over 30 characters.");
    if (typeof info.subtitle === "string" && info.subtitle.length > 30) {
      problems.push("The subtitle is over 30 characters.");
    }
  }
  if (shots.length !== 0 && (shots.length < 3 || shots.length > 10)) {
    problems.push(`There are ${shots.length} iPhone screenshots; use none yet, or 3 to 10.`);
  }
  for (const shot of shots) {
    try {
      const { width, height } = readImageSize(resolve(baseDir, shot));
      if (width !== SHOT_WIDTH || height !== SHOT_HEIGHT) {
        problems.push(`Screenshot ${shot} is ${width}x${height}; it must be ${SHOT_WIDTH}x${SHOT_HEIGHT}.`);
      }
    } catch {
      problems.push(`Screenshot ${shot} is missing or is not a PNG file.`);
    }
  }

  for (const key of FORBIDDEN_REVIEW) {
    if (apple.review && key in apple.review) {
      problems.push(`review.${key} must not be committed; the workflow adds it.`);
    }
  }
  for (const key of FORBIDDEN_INFO) {
    if (key in info) problems.push(`info.${key} must not be committed; the workflow adds it.`);
  }
  for (const text of strings(config)) {
    if (text.split(REVIEWER_EMAIL).join("").includes("@")) {
      problems.push(`A value contains an "@" (only ${REVIEWER_EMAIL} is allowed): ${text.slice(0, 40)}`);
    }
  }
  return problems;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mobile = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/mobile");
  let problems;
  try {
    const config = JSON.parse(readFileSync(resolve(mobile, "store.config.json"), "utf8"));
    problems = checkStore(config, undefined, mobile);
  } catch (error) {
    problems = [`store.config.json cannot be read: ${error.message}`];
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}
