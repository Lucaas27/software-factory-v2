const RELOADED_AT = "factory.signInReloadAt";

/** The pages show sign-in when the session has ended, so load this one again. */
function reloadForSignIn(): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    // Once a minute at most: a reload that does not fix it must not loop.
    if (Date.now() - Number(window.sessionStorage.getItem(RELOADED_AT) ?? 0) < 60_000) {
      return;
    }

    window.sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  } catch {
    return;
  }

  window.location.reload();
}

/** A sign-in proxy in front of the factory answers an ended session with a redirect, which `fetch` rejects. */
async function redirects(path: string): Promise<boolean> {
  try {
    const response = await fetch(path, { cache: "no-store", credentials: "same-origin", redirect: "manual" });

    return response.type === "opaqueredirect";
  } catch {
    return false;
  }
}

/** `fetch` for the dashboard API: goes to sign-in once the session has ended. */
export async function sessionFetch(path: string, init: RequestInit): Promise<Response> {
  let response: Response;

  try {
    response = await fetch(path, init);
  } catch (error) {
    // Only after a read: a write that failed must send nothing more until the person retries it.
    if ((init.method ?? "GET") === "GET" && !init.signal?.aborted && (await redirects(path))) {
      reloadForSignIn();
    }

    throw error;
  }

  if (response.status === 401) {
    reloadForSignIn();
  }

  return response;
}
