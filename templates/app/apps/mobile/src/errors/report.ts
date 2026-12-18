// The phone sends its JavaScript errors to its own API's /errors route, which logs them for the factory.
// Nothing here may throw: reporting an error must never cause another one.

export type ReportOptions = {
  apiUrl: string;
  fatal: boolean;
  version: string;
  updateId: string | null;
  fetcher?: typeof fetch;
};

type Handler = (error: unknown, isFatal?: boolean) => void;

// The shape of React Native's global ErrorUtils that is used here (injected in tests).
type ErrorUtilsLike = { getGlobalHandler(): Handler; setGlobalHandler(handler: Handler): void };

export type InstallOptions = Omit<ReportOptions, "fatal"> & { errorUtils?: ErrorUtilsLike };

const MAX_MESSAGE = 500;
const MAX_STACK = 2000;

function describe(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message || error.name || "Unknown error", stack: error.stack };
  }
  // The API refuses an empty message, so an empty thrown string is replaced.
  return { message: String(error) || "Unknown error" };
}

export async function reportError(error: unknown, options: ReportOptions): Promise<void> {
  try {
    const { message, stack } = describe(error);
    const send = options.fetcher ?? fetch;
    await send(`${options.apiUrl}/errors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: message.slice(0, MAX_MESSAGE),
        stack: stack?.slice(0, MAX_STACK),
        fatal: options.fatal,
        version: options.version,
        updateId: options.updateId,
      }),
    });
  } catch {
    // Offline, or the API is down: there is nothing more to do.
  }
}

// A hot reload runs the layout again; chaining a second handler would report every error twice.
let installed = false;

// Reports first, then hands the error to the handler that was there before, so the red box and the crash still happen.
export function installErrorReporting(options: InstallOptions): void {
  if (installed) return;
  installed = true;
  const errorUtils = options.errorUtils ?? ErrorUtils;
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    void reportError(error, { ...options, fatal: isFatal === true });
    previous(error, isFatal);
  });
}
