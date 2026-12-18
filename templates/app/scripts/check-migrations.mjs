// Migrations only add: new tables, columns, indexes and seed rows. Removing or renaming
// is not supported for now: every migration file is checked, so ask the owner.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ALLOWED = [
  /^CREATE\s+TABLE\b/i,
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i,
  /^ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b/i,
  // Plain inserts only: OR REPLACE and the like, or ON CONFLICT ... DO UPDATE, change existing rows.
  /^INSERT\s+(?:OR\s+IGNORE\s+)?INTO\b(?!.*\bDO\s+UPDATE\b)/i,
];

// Splits SQL into statements with comments and string contents blanked out, so a ";" or a
// keyword inside either cannot mislead the check. Each statement keeps the line it starts on.
function statements(sql) {
  const found = [];
  let text = "";
  let line = 1;
  let startLine = 0;
  let unterminated = null;
  const add = (chars) => {
    if (startLine === 0 && chars.trim() !== "") startLine = line;
    text += chars;
  };
  const end = () => {
    if (text.trim() !== "") found.push({ line: startLine, text: text.trim().replace(/\s+/g, " ") });
    text = "";
    startLine = 0;
  };
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      const stop = close === -1 ? sql.length : close + 2;
      if (close === -1) unterminated = { line, what: "comment" };
      for (const c of sql.slice(i, stop)) if (c === "\n") line++;
      add(" ");
      i = stop;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      // A doubled quote inside a literal reads as two literals side by side, which is fine here.
      let j = i + 1;
      while (j < sql.length && sql[j] !== ch) {
        if (sql[j] === "\n") line++;
        j++;
      }
      if (j >= sql.length) unterminated = { line, what: "string" };
      add(`${ch}${ch}`);
      i = j + 1;
    } else if (ch === "[") {
      // A bracketed identifier ends at "]" and has no escape.
      const close = sql.indexOf("]", i + 1);
      const stop = close === -1 ? sql.length : close + 1;
      if (close === -1) unterminated = { line, what: "identifier" };
      for (const c of sql.slice(i, stop)) if (c === "\n") line++;
      add("[]");
      i = stop;
    } else if (ch === ";") {
      end();
      i++;
    } else {
      if (ch === "\n") line++;
      add(ch);
      i++;
    }
  }
  end();
  return { found, unterminated };
}

// files: [{ path, text }]. Returns [{ path, line, message }].
export function findMigrationProblems(files) {
  const problems = [];
  for (const { path, text } of files) {
    const { found, unterminated } = statements(text);
    for (const statement of found) {
      if (ALLOWED.some((pattern) => pattern.test(statement.text))) continue;
      problems.push({ path, line: statement.line, message: statement.text.slice(0, 60) });
    }
    if (unterminated) {
      problems.push({ path, line: unterminated.line, message: `unterminated ${unterminated.what}` });
    }
  }
  return problems;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const dir = process.argv[2] ?? fileURLToPath(new URL("../apps/api/migrations", import.meta.url));
  let names;
  try {
    names = readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".sql"))
      .sort();
  } catch (error) {
    console.error(`check-migrations: cannot read ${dir}: ${error.code ?? error.message}`);
    process.exit(1);
  }
  const files = names.map((name) => ({ path: name, text: readFileSync(join(dir, name), "utf8") }));
  const problems = findMigrationProblems(files);
  for (const p of problems) console.error(`${p.path}:${p.line}: ${p.message}`);
  if (problems.length > 0) {
    console.error(
      "Migrations may only add (tables, columns, indexes, seed rows). Removing or renaming is not supported for now; ask the owner.",
    );
  }
  process.exit(problems.length > 0 ? 1 : 0);
}
