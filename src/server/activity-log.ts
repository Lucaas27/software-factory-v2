import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../storage/database.ts";

// The dashboard's log: what changed since the last look, read from the tables that already record it, so that
// `docker logs` shows what the factory is doing. History from before the start is not repeated.

const oneLine = (text: unknown, max = 300): string => String(text).replace(/\s+/g, " ").trim().slice(0, max);
const short = (id: unknown): string => String(id).slice(0, 8);

type Source = {
  table: string;
  select: string;
  line: (row: Record<string, unknown>) => string;
};

const sources: readonly Source[] = [
  {
    table: "job_events",
    select: `SELECT e.rowid AS at_row, e.job_id, e.type, e.data, j.title FROM job_events e
      JOIN jobs j ON j.id = e.job_id WHERE e.rowid > ? ORDER BY e.rowid LIMIT 500`,
    line: (row) => {
      const change =
        row.type === "state_changed" ? (JSON.parse(String(row.data)) as { from: string; to: string }) : null;
      const what = change ? `${change.from} -> ${change.to}` : String(row.type);

      return `[job ${short(row.job_id)}] ${what} "${oneLine(row.title, 120)}"`;
    },
  },
  {
    table: "job_notes",
    select: "SELECT rowid AS at_row, job_id, source, text FROM job_notes WHERE rowid > ? ORDER BY rowid LIMIT 500",
    line: (row) => `[job ${short(row.job_id)}] ${row.source}: ${oneLine(row.text)}`,
  },
  {
    table: "job_deliveries",
    select: `SELECT rowid AS at_row, job_id, status, detail FROM job_deliveries WHERE rowid > ?
      ORDER BY rowid LIMIT 500`,
    line: (row) => `[job ${short(row.job_id)}] delivery ${row.status}: ${oneLine(row.detail)}`,
  },
  {
    table: "audit_log",
    select: "SELECT rowid AS at_row, actor, action, summary FROM audit_log WHERE rowid > ? ORDER BY rowid LIMIT 500",
    line: (row) => `[${row.actor}] ${row.action}: ${oneLine(row.summary)}`,
  },
];

export function activityLog(databasePath: string, log: (line: string) => void = console.log) {
  const db: DatabaseSync = openDatabase(databasePath);
  const seen = new Map(
    sources.map(({ table }) => [
      table,
      Number(db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS last FROM ${table}`).get()!.last),
    ]),
  );

  return {
    poll(): void {
      for (const { table, select, line } of sources) {
        for (const row of db.prepare(select).all(seen.get(table)!)) {
          seen.set(table, Number(row.at_row));
          log(line(row));
        }
      }
    },
    close: (): void => db.close(),
  };
}
