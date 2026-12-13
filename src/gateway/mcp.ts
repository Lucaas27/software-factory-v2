// What the gateway and the tool list both need to speak MCP over HTTP.

export class UpstreamError extends Error {}
export class TooLargeError extends Error {}
export class SessionEndedError extends Error {}
export class RefusedError extends UpstreamError {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export type Answer = { jsonrpc: "2.0"; id: string | number; result?: any; error?: unknown };

// Far fewer bytes than the size limit can still make millions of objects once read, so those are counted first.
const maxValues = 200_000;

/** Refuses JSON with more lists, objects and items than the limit. Text inside strings does not count. */
function countValues(text: string): void {
  let inString = false;
  let values = 0;

  for (let at = 0; at < text.length; at++) {
    const character = text[at];

    if (inString) {
      if (character === "\\") {
        at++;
      } else if (character === '"') {
        inString = false;
      }
    } else if (character === '"') {
      inString = true;
    } else if ((character === "[" || character === "{" || character === ",") && ++values > maxValues) {
      throw new TooLargeError();
    }
  }
}

/** Bytes gathered into one growing buffer: a server may send them a few at a time. */
function gathering(limit: number) {
  let buffer = Buffer.allocUnsafe(65_536);
  let size = 0;

  return {
    add(chunk: Uint8Array): Buffer {
      if (size + chunk.byteLength > limit) {
        throw new TooLargeError();
      }

      if (size + chunk.byteLength > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.max(buffer.length * 2, size + chunk.byteLength));
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }

      buffer.set(chunk, size);
      size += chunk.byteLength;

      return buffer.subarray(0, size);
    },
    all: () => buffer.subarray(0, size),
  };
}

export async function readText(source: Request | Response, limit: number): Promise<string> {
  const gathered = gathering(limit);
  const reader = source.body?.getReader();

  while (reader) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    try {
      gathered.add(value);
    } catch (error) {
      await reader.cancel();
      throw error;
    }
  }

  return gathered.all().toString("utf8");
}

/**
 * The answer to `id` in a reply. A server may keep an event stream open after answering, so a stream is read only up
 * to the event that holds the answer.
 */
export async function readAnswer(response: Response, id: string | number, limit: number): Promise<Answer | undefined> {
  const type = response.headers.get("content-type") ?? "";

  if (!type.includes("text/event-stream")) {
    return answerTo(id, type, await readText(response, limit));
  }

  const gathered = gathering(limit);
  const reader = response.body?.getReader();
  let start = 0;
  let scanned = 0;

  try {
    while (reader) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      const bytes = gathered.add(value);

      // An event ends at an empty line. A line ends in LF, CR or both, none of which is part of another character.
      for (; scanned < bytes.length; scanned++) {
        const byte = bytes[scanned];
        const before = bytes[scanned - 1];
        const ends = (value: number | undefined) => value === 10 || value === 13;

        if (ends(byte) && ends(before) && !(before === 13 && byte === 10)) {
          const found = answerTo(id, type, bytes.toString("utf8", start, scanned + 1));

          if (found) {
            return found;
          }

          start = scanned + 1;
        }
      }
    }

    return answerTo(id, type, gathered.all().toString("utf8", start));
  } finally {
    // Ends a stream the server left open; after the end of one it does nothing.
    await reader?.cancel().catch(() => {});
  }
}

/** The message answering `id`, from a plain or a streamed reply, or undefined. Anything else sent is dropped. */
export function answerTo(id: string | number, type: string, text: string): Answer | undefined {
  const candidates = type.includes("text/event-stream")
    ? text.split(/(?:\r\n|\r(?!\n)|\n){2}/).map((event) =>
        event
          .split(/\r\n|\r|\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n"),
      )
    : [text];

  for (const candidate of candidates) {
    if (!candidate.trim()) {
      continue;
    }

    countValues(candidate);
    const value = JSON.parse(candidate) as Answer;

    if (value?.id === id && (value.result !== undefined || value.error !== undefined)) {
      return value;
    }
  }

  return undefined;
}
