import { createHmac } from "node:crypto";
import { standInPrefix } from "./protect.ts";

/**
 * The same value, job and name always give the same stand-in, so it needs no storage and both the claim and the proxy
 * can work it out. It keeps a short prefix, the length and the kind of characters, which some tools check.
 */
export function standInFor(key: Buffer, scope: string, name: string, value: string): string {
  let bytes = Buffer.alloc(0);
  let at = 0;
  let block = 0;

  const next = (below: number): number => {
    if (at === bytes.length) {
      bytes = createHmac("sha256", key).update(`stand-in:${scope}:${name}:${value}:${block++}`).digest();
      at = 0;
    }

    return bytes[at++]! % below;
  };
  const from = (characters: string) => characters[next(characters.length)]!;
  const prefix = standInPrefix(value);
  const rest = value.slice(prefix.length);
  const hex = /^[0-9a-f]+$/.test(rest);
  const lower = "abcdefghijklmnopqrstuvwxyz";

  return (
    prefix +
    rest.replace(/[A-Za-z0-9]/g, (character) => {
      if (hex) {
        return from("0123456789abcdef");
      }

      if (/[0-9]/.test(character)) {
        return from("0123456789");
      }

      return from(/[a-z]/.test(character) ? lower : lower.toUpperCase());
    })
  );
}
