// Putting a real value where a stand-in was sent, and the stand-in back where a service repeats the real value.
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import { Transform } from "node:stream";
import type { Swap } from "../storage/protected.ts";

/** Text to replace and what to put there. The two are the same number of bytes, so lengths stay true. */
export type Pair = [from: string, to: string];

// Header text and bodies are handled as one character per byte, so nothing is lost on the way through.
const bytes = (value: string) => Buffer.from(value, "utf8").toString("latin1");

export function replaced(text: string, pairs: readonly Pair[]): string {
  let result = text;

  // Longest first: a secret that contains another must be found whole.
  for (const [from, to] of [...pairs].sort((a, b) => b[0].length - a[0].length)) {
    result = result.replaceAll(from, () => to);
  }

  return result;
}

export const outward = (swaps: readonly Swap[]): Pair[] => swaps.map((s) => [bytes(s.standIn), bytes(s.real)]);
export const inward = (swaps: readonly Swap[]): Pair[] => swaps.map((s) => [bytes(s.real), bytes(s.standIn)]);

function swappedValue(value: string, pairs: readonly Pair[], back: Pair[]): string {
  const basic = /^(Basic\s+)([A-Za-z0-9+/=]+)\s*$/i.exec(value);

  if (basic) {
    const decoded = Buffer.from(basic[2]!, "base64").toString("latin1");
    const changed = replaced(decoded, pairs);

    if (changed !== decoded) {
      const encoded = Buffer.from(changed, "latin1").toString("base64");
      // A service may repeat it as it arrived.
      back.push([encoded, basic[2]!]);

      return `${basic[1]}${encoded}`;
    }
  }

  return replaced(value, pairs);
}

/** `changed` says whether a stand-in was found; `back` hides what the swap made. */
export function swapHeaders(headers: IncomingHttpHeaders, pairs: readonly Pair[]) {
  const result: OutgoingHttpHeaders = {};
  const back: Pair[] = [];
  let changed = false;

  for (const [name, value] of Object.entries(headers)) {
    const swapOne = (item: string) => {
      const next = swappedValue(item, pairs, back);
      changed ||= next !== item;

      return next;
    };

    if (value !== undefined) {
      result[name] = Array.isArray(value) ? value.map(swapOne) : swapOne(value);
    }
  }

  return { headers: result, back, changed };
}

/** Replaces across chunk edges, by holding back one byte less than the longest thing looked for. */
export function scrubber(pairs: readonly Pair[]): Transform {
  const hold = Math.max(0, ...pairs.map(([from]) => from.length - 1));
  let carry = "";

  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const text = replaced(carry + chunk.toString("latin1"), pairs);
      const cut = Math.max(0, text.length - hold);
      carry = text.slice(cut);
      done(null, Buffer.from(text.slice(0, cut), "latin1"));
    },
    flush(done) {
      done(null, Buffer.from(carry, "latin1"));
    },
  });
}
