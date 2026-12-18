import sodium from "libsodium-wrappers";
import { z } from "zod";

// Copying secrets into a repository and starting its workflows is done by the factory itself, on the
// owner's approval. Agents never get this. Response bodies are never read into messages, so a token or a
// secret that a server echoes back cannot leak through an error.

export class ActionsSecretError extends Error {
  /** The scopes GitHub says the token has (x-oauth-scopes), when it said; lets a caller tell a missing scope. */
  readonly grantedScopes: string[] | undefined;

  constructor(message: string, grantedScopes?: string[]) {
    super(message);
    this.name = "ActionsSecretError";
    this.grantedScopes = grantedScopes;
  }
}

const SIGN_IN_AGAIN = "GitHub did not allow this. Sign out, sign in with GitHub again, then try again.";
const MAX_VALUE_BYTES = 48 * 1024;
const publicKey = z.object({ key_id: z.string().min(1), key: z.string().min(1) });

function repositoryUrl(owner: string, name: string): string {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

async function call(
  fetcher: typeof fetch,
  token: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<Response> {
  try {
    return await fetcher(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "software-factory",
        "x-github-api-version": "2022-11-28",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ActionsSecretError("GitHub could not be reached. Try again.");
  }
}

function refused(response: Response, what: string): ActionsSecretError {
  const header = response.headers.get("x-oauth-scopes");
  const scopes = header === null ? undefined : header.split(/[\s,]+/).filter(Boolean);
  const denied = response.status === 401 || response.status === 403 || response.status === 404;
  return new ActionsSecretError(
    denied ? SIGN_IN_AGAIN : `GitHub could not ${what} (${response.status}). Try again.`,
    scopes,
  );
}

/** Seals each secret against the repository's public key and puts it; a put overwrites, so a retry is safe. */
export async function putActionsSecrets(
  input: { owner: string; name: string; secrets: Record<string, string> },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const entries = Object.entries(input.secrets);

  // Everything is checked before the first call, so a bad entry leaves the repository's list untouched.
  for (const [secretName, value] of entries) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(secretName) || secretName.length > 100 || secretName.startsWith("GITHUB_")) {
      throw new ActionsSecretError(
        `"${secretName.slice(0, 40)}" is not a name GitHub allows for an Actions secret: use capitals, digits and underscores, start with a capital, and do not start with GITHUB_.`,
      );
    }
    if (value.length === 0) throw new ActionsSecretError(`The secret ${secretName} is empty.`);
    if (new TextEncoder().encode(value).length > MAX_VALUE_BYTES) {
      throw new ActionsSecretError(`The secret ${secretName} is larger than the 48 KB GitHub allows.`);
    }
  }
  if (entries.length === 0) return;

  const base = repositoryUrl(input.owner, input.name);
  const keyResponse = await call(fetcher, token, "GET", `${base}/actions/secrets/public-key`);
  if (!keyResponse.ok) throw refused(keyResponse, "read the repository key");

  let key: z.infer<typeof publicKey>;
  try {
    key = publicKey.parse(await keyResponse.json());
  } catch {
    throw new ActionsSecretError("GitHub sent a repository key that could not be read. Try again.");
  }

  await sodium.ready;
  let recipient: Uint8Array;
  try {
    recipient = sodium.from_base64(key.key, sodium.base64_variants.ORIGINAL);
    if (recipient.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new Error("length");
  } catch {
    throw new ActionsSecretError("GitHub sent a repository key that could not be read. Try again.");
  }

  for (const [secretName, value] of entries) {
    const encrypted = sodium.to_base64(sodium.crypto_box_seal(value, recipient), sodium.base64_variants.ORIGINAL);
    const response = await call(fetcher, token, "PUT", `${base}/actions/secrets/${secretName}`, {
      encrypted_value: encrypted,
      key_id: key.key_id,
    });
    if (!response.ok) throw refused(response, `save the secret ${secretName}`);
  }
}

/** Starts a workflow that has a `workflow_dispatch` trigger; GitHub answers 204 and nothing else. */
export async function dispatchWorkflow(
  input: { owner: string; name: string; workflow: string; ref: string },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(input.workflow)) {
    throw new ActionsSecretError(`"${input.workflow.slice(0, 60)}" is not a workflow file name.`);
  }
  if (!/^[A-Za-z0-9._/-]{1,255}$/.test(input.ref)) {
    throw new ActionsSecretError("The branch to run the workflow on is not a valid name.");
  }

  const response = await call(
    fetcher,
    token,
    "POST",
    `${repositoryUrl(input.owner, input.name)}/actions/workflows/${input.workflow}/dispatches`,
    { ref: input.ref },
  );
  if (response.status !== 204) throw refused(response, `start ${input.workflow}`);
}
