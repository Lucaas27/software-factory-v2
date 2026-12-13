// What the gateway and the tool list both need to speak MCP over HTTP.

export class UpstreamError extends Error {}
export class TooLargeError extends Error {}

export type Answer = { jsonrpc: "2.0"; id: string | number; result?: any; error?: unknown };

export async function readText(source: Request | Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = source.body?.getReader();

  while (reader) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    size += value.byteLength;

    if (size > limit) {
      await reader.cancel();
      throw new TooLargeError();
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** The message answering `id`, from a plain or a streamed reply, or undefined. Anything else sent is dropped. */
export function answerTo(id: string | number, type: string, text: string): Answer | undefined {
  const candidates = type.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n"),
      )
    : [text];

  for (const candidate of candidates) {
    if (!candidate.trim()) {
      continue;
    }

    const value = JSON.parse(candidate) as Answer;

    if (value?.id === id && (value.result !== undefined || value.error !== undefined)) {
      return value;
    }
  }

  return undefined;
}
