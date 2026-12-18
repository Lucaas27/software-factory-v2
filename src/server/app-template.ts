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

const webMarker = /[ \t\r]*(?:# web|\/\/ web|<!-- web -->)[ \t\r]*$/;

/** Drops or cleans the lines a web-only marker ends. A kept line loses its marker and the space before it. */
function applyWebMarkers(content: string, web: boolean): string {
  const lines: string[] = [];
  for (const line of content.split("\n")) {
    if (!webMarker.test(line)) lines.push(line);
    else if (web) lines.push(line.replace(webMarker, line.endsWith("\r") ? "\r" : ""));
  }
  return lines.join("\n");
}

/** The name as the template shows it: one line, trimmed. The same cleaning `renderTemplate` applies. */
export function appDisplayName(value: string): string {
  return displayNameShape.parse(value);
}

export type RenderInput = { directory: string; owner: string; name: string; displayName: string; web: boolean };

/** The template's files with placeholders filled. Binary files are passed through unchanged. */
export async function renderTemplate(input: RenderInput): Promise<{ path: string; bytes: Buffer }[]> {
  const owner = ownerShape.parse(input.owner);
  const name = nameShape.parse(input.name);
  const displayName = displayNameShape.parse(input.displayName);
  // Backslash and quote are escaped because the name lands inside quoted strings.
  const quoted = displayName.replace(/[\\"]/g, "\\$&");
  const values: Record<string, string> = {
    name,
    slug: slugOf(name),
    displayName: quoted,
    bundleId: bundleId(owner, name),
    owner,
  };

  const gitignore = await readFile(join(input.directory, ".gitignore"), "utf8").catch(() => "");
  const paths = (await listFiles(input.directory, ignoreMatchers(gitignore))).sort();
  const files: { path: string; bytes: Buffer }[] = [];
  for (const path of paths) {
    if (!input.web && (path === "apps/web" || path.startsWith("apps/web/"))) continue;
    const bytes = await readFile(join(input.directory, path));
    const content = asText(bytes);
    if (content === null) {
      files.push({ path, bytes });
      continue;
    }
    const kept = applyWebMarkers(content, input.web);
    // A function replacer keeps "$&" and friends in a name from being read as patterns.
    const filled = kept.replace(
      /\{\{(name|slug|displayName|bundleId|owner)\}\}/g,
      (_match, key: string) => values[key] ?? "",
    );
    // A misspelt placeholder would ship as text, so stop. Actions' "dollar double brace" and JSX styles do not match.
    const left = leftover.exec(filled);
    if (left) throw new Error(`${path} still has the placeholder ${left[0]} after rendering.`);
    files.push({ path, bytes: Buffer.from(filled, "utf8") });
  }
  return files;
}
