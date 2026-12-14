// How a secret's protection is kept in its row.
import type { Protection } from "../secrets/protect.ts";

export function protectionColumns(protection: Protection | null): [string | null, number] {
  return protection ? [JSON.stringify(protection.hosts), protection.inBody ? 1 : 0] : [null, 0];
}

export function protectionFrom(row: { hosts: string | null; in_body: number }): Protection | null {
  return row.hosts ? { hosts: JSON.parse(row.hosts) as string[], inBody: row.in_body === 1 } : null;
}
