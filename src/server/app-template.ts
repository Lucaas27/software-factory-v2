import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

// Turns templates/app into the files of a new product repository. Nothing here touches GitHub.

const MAX_SLUG = 40;
const ownerShape = z.string().regex(/^[A-Za-z0-9-]{1,39}$/, "The owner is not a GitHub account name.");
const nameShape = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "The repository name has characters GitHub does not allow.")
  .refine((value) => value !== "." && value !== "..", "Choose another repository name.");
// One line of plain text: it is written inside quoted strings in the template's config files.
const displayNameShape = z
  .string()
  .transform((value) => value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim())
  .pipe(z.string().min(1, "The product needs a name.").max(100));

/** Lowercase letters, digits and dashes, at most 40 characters: the same rule as the template's own names script. */
export function slugOf(name: string): string {
  const dashed = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return dashed.slice(0, MAX_SLUG).replace(/-+$/, "") || "app";
}

/** `app.<owner>.<name>`: each part lowercase letters and digits only, so iOS and Android both accept it. */
export function bundleId(owner: string, name: string): string {
  const segment = (value: string) => {
    const cleaned = value.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (cleaned === "") return "app";
    // Both platforms need a segment to begin with a letter.
    return /^[a-z]/.test(cleaned) ? cleaned : `x${cleaned}`;
  };
  return `app.${segment(owner)}.${segment(name)}`;
}

// Build output and tools that a template folder can hold on a developer's disk but must never ship.
const ALWAYS_SKIPPED = [
  ".git",
  "node_modules",
  "dist",
  ".expo",
  ".wrangler",
  "coverage",
  ".fp-fixture-*",
  "wrangler.*.tmp.jsonc",
];

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

/** Simple .gitignore lines (a name or a glob, no path or negation) matched against each file or folder name. */
function ignoreMatchers(gitignore: string): RegExp[] {
  const patterns = gitignore
    .split("\n")
    .map((line) => line.trim().replace(/\/$/, ""))
    .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("!") && !line.includes("/"));
  return [...ALWAYS_SKIPPED, ...patterns].map(globToRegExp);
}

async function listFiles(root: string, ignored: RegExp[], relative = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(root, relative))) {
    if (ignored.some((pattern) => pattern.test(entry))) continue;
    const path = relative ? `${relative}/${entry}` : entry;
    // A link could point outside the template, so only plain files and folders count.
    const info = await lstat(join(root, path));
    if (info.isDirectory()) found.push(...(await listFiles(root, ignored, path)));
    else if (info.isFile()) found.push(path);
  }
  return found;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function asText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

const leftover = /(?<!\$)\{\{\s*[A-Za-z_]\w*\s*\}\}/;

// A marker ends a line, in the comment style of its file. "web" lines only belong to a product with a web app and
// "phone" lines only to one with a phone app. A block of lines sits between "phone-start" and "phone-end" lines.
const lineMarker = /[ \t\r]*(?:# |\/\/ |<!-- )(web|phone)(?: -->)?[ \t\r]*$/;
const blockMarker = /^[ \t]*(?:# |\/\/ |<!-- )phone-(start|end)(?: -->)?[ \t\r]*$/;

/** Drops or cleans the lines the markers end. A kept line loses its marker and the space before it. */
function applyMarkers(content: string, parts: { web: boolean; mobile: boolean }): string {
  const lines: string[] = [];
  let skipping = false;
  let afterBlock = false;
  for (const line of content.split("\n")) {
    const block = blockMarker.exec(line);
    if (block) {
      afterBlock = true;
      skipping = block[1] === "start" && !parts.mobile;
      continue;
    }
    if (skipping) continue;
    // A block marker never leaves two blank lines side by side.
    if (afterBlock && line.trim() === "" && lines.at(-1)?.trim() === "") continue;
    afterBlock = false;
    const marker = lineMarker.exec(line);
    if (!marker) lines.push(line);
    else if (marker[1] === "web" ? parts.web : parts.mobile)
      lines.push(line.replace(lineMarker, line.endsWith("\r") ? "\r" : ""));
  }
  return lines.join("\n");
}

/** The root package.json without what only the phone app needs. JSON has no comments, so it is edited as data. */
function withoutPhone(content: string): string {
  const root = JSON.parse(content) as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
  };
  for (const name of ["eas-cli", "@expo/fingerprint"]) delete root.devDependencies?.[name];
  delete root.overrides?.["react-native"];
  if (root.scripts?.check) root.scripts.check = root.scripts.check.replace(" && node scripts/store-check.mjs", "");

  return `${JSON.stringify(root, null, 2)}\n`;
}

/** The name as the template shows it: one line, trimmed. The same cleaning `renderTemplate` applies. */
export function appDisplayName(value: string): string {
  return displayNameShape.parse(value);
}

export type RenderInput = {
  directory: string;
  owner: string;
  name: string;
  displayName: string;
  web: boolean;
  /** The phone app. Left out, the product is its web app alone. Defaults to true. */
  mobile?: boolean;
  /** The Expo project the factory created. Left out, the phone build waits for the owner to make one. */
  expo?: { owner: string; projectId: string };
};

// Both land inside quoted strings, so only the characters Expo itself uses are let through.
const expoShape = z.object({
  owner: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  projectId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
});
/** What app.config.ts holds until there is an Expo project; the staging workflow looks for it. */
export const expoProjectPlaceholder = "EAS_PROJECT_ID_PLACEHOLDER";

// Files that only a phone app needs. The folder apps/mobile is left out with them.
const phoneOnly = new Set([
  ".github/workflows/store-review.yml",
  ".github/workflows/setup-signing.yml",
  "scripts/ios-signing.mjs",
  "scripts/ios-signing.test.mjs",
  "scripts/submit-profile.mjs",
  "scripts/submit-profile.test.mjs",
  "scripts/fingerprint.mjs",
  "scripts/fingerprint.test.mjs",
  "scripts/native-changed.mjs",
  "scripts/native-changed.test.mjs",
  "scripts/store-check.mjs",
  "scripts/store-check.test.mjs",
  "scripts/store-submit.mjs",
  "scripts/store-submit.test.mjs",
  "apps/web/src/features/landing/landing.logic.test.ts",
  "apps/web/src/features/landing/landing.logic.ts",
  "apps/web/src/features/landing/landing.screen.test.tsx",
  "apps/web/src/features/landing/landing.screen.tsx",
  "apps/web/src/features/landing/use-store-link.ts",
]);

/** The template's files with placeholders filled. Binary files are passed through unchanged. */
export async function renderTemplate(input: RenderInput): Promise<{ path: string; bytes: Buffer }[]> {
  const owner = ownerShape.parse(input.owner);
  const name = nameShape.parse(input.name);
  const displayName = displayNameShape.parse(input.displayName);
  const mobile = input.mobile !== false;
  const expo = input.expo ? expoShape.parse(input.expo) : undefined;
  // Backslash and quote are escaped because the name lands inside quoted strings.
  const quoted = displayName.replace(/[\\"]/g, "\\$&");
  const values: Record<string, string> = {
    name,
    slug: slugOf(name),
    displayName: quoted,
    bundleId: bundleId(owner, name),
    owner,
    expoProjectId: expo?.projectId ?? expoProjectPlaceholder,
    expoOwner: expo?.owner ?? "",
  };

  const gitignore = await readFile(join(input.directory, ".gitignore"), "utf8").catch(() => "");
  const paths = (await listFiles(input.directory, ignoreMatchers(gitignore))).sort();
  const files: { path: string; bytes: Buffer }[] = [];
  for (const path of paths) {
    if (!input.web && (path === "apps/web" || path.startsWith("apps/web/"))) continue;
    // The short README stands in for the long one when there is no phone app.
    if (path === "README.web-only.md" && mobile) continue;
    if (!mobile && path === "README.md") continue;
    if (!mobile && (phoneOnly.has(path) || path === "apps/mobile" || path.startsWith("apps/mobile/"))) continue;
    const bytes = await readFile(join(input.directory, path));
    const content = asText(bytes);
    if (content === null) {
      files.push({ path, bytes });
      continue;
    }
    const kept =
      path === "package.json" && !mobile ? withoutPhone(content) : applyMarkers(content, { web: input.web, mobile });
    // A function replacer keeps "$&" and friends in a name from being read as patterns.
    const filled = kept.replace(
      /\{\{(name|slug|displayName|bundleId|owner|expoProjectId|expoOwner)\}\}/g,
      (_match, key: string) => values[key] ?? "",
    );
    // A misspelt placeholder would ship as text, so stop. Actions' "dollar double brace" and JSX styles do not match.
    const left = leftover.exec(filled);
    if (left) throw new Error(`${path} still has the placeholder ${left[0]} after rendering.`);
    files.push({
      path: !mobile && path === "README.web-only.md" ? "README.md" : path,
      bytes: Buffer.from(filled, "utf8"),
    });
  }
  return files;
}
