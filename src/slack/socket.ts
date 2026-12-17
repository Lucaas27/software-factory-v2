import { SlackApiError } from "./client.ts";

// One Socket Mode connection to Slack: opened from here, so the factory needs no address Slack can reach. Slack closes
// it every few hours; it is then opened again.

export type SocketLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
};

export type SlackSocketOptions = {
  appToken: string;
  url: (appToken: string) => Promise<string>;
  onEnvelope: (envelope: unknown) => Promise<void>;
  /** Null while connected, else Slack's short word for what is wrong. */
  onProblem: (problem: string | null) => void;
  open?: (url: string) => SocketLike;
  now?: () => number;
};

const firstWaitMs = 5_000;
const longestWaitMs = 5 * 60_000;
// A connection can die without either end being told. Replacing it now and then bounds how long that goes unnoticed.
const oldestMs = 30 * 60_000;

export class SlackSocket {
  private socket: SocketLike | null = null;
  private opening = false;
  private stopped = false;
  private waitMs = 0;
  private notBefore = 0;
  private openedAt = 0;
  // One envelope at a time, in the order they came.
  private handling: Promise<void> = Promise.resolve();
  private readonly options: SlackSocketOptions;
  private readonly now: () => number;

  constructor(options: SlackSocketOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  get appToken(): string {
    return this.options.appToken;
  }

  /** Opens the connection when there is none and it is time to try. Called on every round. */
  async ensure(): Promise<void> {
    if (this.socket && this.now() - this.openedAt > oldestMs) {
      const old = this.socket;
      this.socket = null;
      old.close();
    }

    if (this.stopped || this.socket || this.opening || this.now() < this.notBefore) {
      return;
    }

    this.opening = true;

    try {
      const url = await this.options.url(this.options.appToken);

      if (this.stopped) {
        return;
      }

      const open = this.options.open ?? ((address: string) => new WebSocket(address) as unknown as SocketLike);
      const socket = open(url);
      this.socket = socket;
      this.openedAt = this.now();
      socket.addEventListener("message", (event) => this.received(socket, event.data));
      const gone = () => {
        if (this.socket === socket) {
          this.socket = null;
          this.later();
        }
      };
      socket.addEventListener("close", gone);
      socket.addEventListener("error", gone);
    } catch (error) {
      this.later();
      this.options.onProblem(error instanceof SlackApiError ? error.code : "unreachable");
    } finally {
      this.opening = false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.socket?.close();
    this.socket = null;
  }

  private later(): void {
    this.waitMs = Math.min(this.waitMs ? this.waitMs * 2 : firstWaitMs, longestWaitMs);
    this.notBefore = this.now() + this.waitMs;
  }

  private received(socket: SocketLike, data: unknown): void {
    let envelope: { type?: unknown; envelope_id?: unknown };

    try {
      envelope = JSON.parse(String(data)) as typeof envelope;
    } catch {
      return;
    }

    if (typeof envelope !== "object" || envelope === null) {
      return;
    }

    if (envelope.type === "hello") {
      this.waitMs = 0;
      this.options.onProblem(null);
      return;
    }

    if (envelope.type === "disconnect") {
      // Slack is about to close this one. The next round opens another.
      if (this.socket === socket) {
        this.socket = null;
      }
      socket.close();
      return;
    }

    if (typeof envelope.envelope_id !== "string") {
      return;
    }

    // Slack waits a few seconds for this and sends the event again without it.
    socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    this.handling = this.handling
      .then(() => this.options.onEnvelope(envelope))
      .catch(() => console.error("[slack] could not handle a message from Slack"));
  }
}
