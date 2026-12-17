import { z } from "zod";

export const designLimits = { files: 40, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024 } as const;

export const requiredDesignFiles = ["index.html", "brief.md", "flow.md", "style.md", "tokens.json"] as const;

// One flat folder plus shots/ keeps every path safe to serve and to commit as it is.
export const designPath = z
  .string()
  .regex(/^(?:[a-z0-9][a-z0-9-]{0,63}\.(?:html|md|json)|shots\/[a-z0-9][a-z0-9-]{0,63}\.png)$/);

type DesignFile = { path: string; bytes: Uint8Array };

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Pages are looked at by the owner on the factory's own address, so nothing in them may run or reach outside.
const refusedInPages: readonly [RegExp, string][] = [
  [/<\s*script\b/, "a script"],
  [/<\s*form\b/, "a form"],
  [/<\s*(?:iframe|frame|frameset)\b/, "a frame"],
  [/<\s*(?:object|embed)\b/, "an embedded object"],
  [/<\s*base\b/, "a <base> tag"],
  [/<\s*meta\b[^>]*http-equiv/, "a <meta http-equiv> tag"],
  [/@import\b/, "an @import"],
  // Browsers read an attribute after a slash or a closing quote too, not only after a space.
  [/[\s/"']on[a-z]+\s*=/, "an event attribute such as onclick"],
  [/javascript:/, "a javascript: address"],
  [/data:text\/html/, "a data:text/html address"],
  // Browsers treat a backslash like a slash in addresses.
  [/=\s*["']?\s*(?:https?:|[/\\]{2})/, "an outside address"],
  [/\bsrcset\s*=\s*["']?[^"'>]*(?:https?:|[/\\]{2})/, "an outside address"],
  [/url\(\s*["']?\s*(?:https?:|[/\\]{2})/, "an outside address"],
  // Escapes are refused rather than decoded: they could only hide an address from the checks above.
  [
    /&(?!(?:amp|lt|gt|quot|apos|nbsp);)[a-z0-9#]/,
    "a character reference other than &amp; &lt; &gt; &quot; &apos; &nbsp;",
  ],
  [/\\/, "a backslash, which CSS reads as an escape"],
  // Browsers drop control characters at the start of an address.
  [/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/, "a control character"],
];

function pageProblem(path: string, bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return `${path} is not UTF-8 text.`;
  }
  // Browsers drop tabs and line breaks inside addresses, so "java\tscript:" still runs.
  const plain = text.toLowerCase().replace(/[\t\n\r]/g, "");
  for (const [pattern, what] of refusedInPages) {
    if (pattern.test(plain)) return `${path} has ${what}; pages must be plain HTML and CSS with no outside addresses.`;
  }
  return null;
}

export function designFileProblem(path: string, bytes: Uint8Array): string | null {
  if (!designPath.safeParse(path).success) {
    return `${JSON.stringify(path)} is not an allowed design file: use name.html, name.md or name.json at the top, or shots/name.png, with lower-case letters, digits and hyphens.`;
  }
  if (bytes.byteLength > designLimits.fileBytes) return `${path} is larger than 512 KB.`;
  if (path.endsWith(".html")) return pageProblem(path, bytes);
  if (path.endsWith(".png")) {
    return pngSignature.every((byte, i) => bytes[i] === byte) ? null : `${path} is not a PNG picture.`;
  }
  if (path.endsWith(".json")) {
    try {
      JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return `${path} is not valid JSON.`;
    }
  }
  return null;
}

/** The first thing wrong with a pack, or null. */
export function designPackProblem(files: readonly DesignFile[]): string | null {
  return designPackProblems(files)[0] ?? null;
}

/** Everything wrong with a pack, in the order designPackProblem checks it, so an agent can fix it all at once. */
export function designPackProblems(files: readonly DesignFile[]): string[] {
  const problems: string[] = [];
  if (files.length > designLimits.files) {
    problems.push(`The design has ${files.length} files; the limit is ${designLimits.files}.`);
  }
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (seen.has(file.path)) {
      problems.push(`${file.path} appears twice in the design.`);
      continue;
    }
    seen.add(file.path);
    const problem = designFileProblem(file.path, file.bytes);
    if (problem) problems.push(problem);
    total += file.bytes.byteLength;
  }
  if (total > designLimits.totalBytes) problems.push("The design is larger than 4 MB in all.");
  const missing = requiredDesignFiles.filter((path) => !seen.has(path));
  if (missing.length > 0) problems.push(`The design is missing ${missing.join(", ")}.`);
  return problems;
}

/** Screens the owner is shown: pages other than the index and each screen's empty, loading and error pages. */
export function screenCount(files: readonly { path: string }[]): number {
  return files.filter(
    (file) =>
      file.path.endsWith(".html") && file.path !== "index.html" && !/-(?:empty|loading|error)\.html$/.test(file.path),
  ).length;
}
