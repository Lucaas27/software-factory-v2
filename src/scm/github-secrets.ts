import sodium from "libsodium-wrappers";
import { z } from "zod";

// Copying secrets into a repository and starting its workflows is done by the factory itself, on the
// owner's approval. Agents never get this. Response bodies are never read into messages, so a token or a
// secret that a server echoes back cannot leak through an error.

export class ActionsSecretError extends Error {
  /** The scopes GitHub says the token has (x-oauth-scopes), when it said; lets a caller tell a missing scope. */
  readonly grantedScopes: string[] | undefined;

  /** Names (never values) of the secrets put before the failure; a put overwrites, so a retry can send them all again. */
  readonly saved: string[];

  constructor(message: string, grantedScopes?: string[], saved: string[] = []) {
    super(message);
    this.name = "ActionsSecretError";
    this.grantedScopes = grantedScopes;
    this.saved = saved;
  }
}

/** GitHub answered 404 to starting a workflow: the file or branch is missing, or a commit made seconds ago is not seen yet. */
export class WorkflowNotFoundError extends ActionsSecretError {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowNotFoundError";
  }
}

const SIGN_IN_AGAIN = "GitHub did not allow this. Sign out, sign in with GitHub again, then try again.";
const MAX_VALUE_BYTES = 48 * 1024;
const publicKey = z.object({ key_id: z.string().min(1), key: z.string().min(1) });

function repositoryUrl(owner: string, name: string): string {
  // encodeURIComponent leaves ".." alone and fetch would fold it into the path, sending the token elsewhere.
  if (!/^[A-Za-z0-9-]{1,39}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name) || name === "." || name === "..") {
    throw new ActionsSecretError("The repository owner or name is not one GitHub allows.");
  }
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

async function call(
  fetcher: typeof fetch,
  token: string,
  method: string,
  url: string,
  body?: unknown,
  saved: string[] = [],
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
    throw new ActionsSecretError("GitHub could not be reached. Try again.", undefined, [...saved]);
  }
}

function refused(response: Response, what: string, saved: string[] = []): ActionsSecretError {
  const header = response.headers.get("x-oauth-scopes");
  const scopes = header === null ? undefined : header.split(/[\s,]+/).filter(Boolean);
  const denied = response.status === 401 || response.status === 403 || response.status === 404;
  return new ActionsSecretError(
    denied ? SIGN_IN_AGAIN : `GitHub could not ${what} (${response.status}). Try again.`,
    scopes,
    saved,
  );
}

/** Seals each secret against the repository's public key and puts it; a put overwrites, so a retry is safe. */
export async function putActionsSecrets(
  input: { owner: string; name: string; secrets: Record<string, string> },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const entries = Object.entries(input.secrets);
  repositoryUrl(input.owner, input.name);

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
  const saved: string[] = [];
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
    const response = await call(
      fetcher,
      token,
      "PUT",
      `${base}/actions/secrets/${secretName}`,
      { encrypted_value: encrypted, key_id: key.key_id },
      saved,
    );
    if (!response.ok) throw refused(response, `save the secret ${secretName}`, saved);
    saved.push(secretName);
  }
}

/** Starts a workflow that has a `workflow_dispatch` trigger; GitHub answers 204 and nothing else. */
export async function dispatchWorkflow(
  input: { owner: string; name: string; workflow: string; ref: string; inputs?: Record<string, string> },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(input.workflow)) {
    throw new ActionsSecretError(`"${input.workflow.slice(0, 60)}" is not a workflow file name.`);
  }
  if (!/^[A-Za-z0-9._/-]{1,255}$/.test(input.ref)) {
    throw new ActionsSecretError("The branch to run the workflow on is not a valid name.");
  }

  for (const [key, value] of Object.entries(input.inputs ?? {})) {
    if (!/^[a-z_]{1,32}$/.test(key) || typeof value !== "string" || value.length > 200) {
      throw new ActionsSecretError("A workflow input has a name or a value GitHub should not be sent.");
    }
  }

  const base = repositoryUrl(input.owner, input.name);
  const response = await call(fetcher, token, "POST", `${base}/actions/workflows/${input.workflow}/dispatches`, {
    ref: input.ref,
    ...(input.inputs ? { inputs: input.inputs } : {}),
  });
  if (response.status === 404 || response.status === 422) {
    // Unlike the secrets calls, here GitHub says "not found" or "unprocessable" for a missing file or branch too.
    const message = `GitHub could not start ${input.workflow} (${response.status}). Check that the file exists on the branch "${input.ref}" and has a workflow_dispatch trigger, and that the branch exists.`;
    throw response.status === 404 ? new WorkflowNotFoundError(message) : new ActionsSecretError(message);
  }
  if (response.status !== 204) throw refused(response, `start ${input.workflow}`);
}

/** The commit a branch points at now. Read just before a setup run, which posts its marker on it. */
export async function branchHead(
  input: { owner: string; name: string; branch: string },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  if (!/^[A-Za-z0-9._/-]{1,255}$/.test(input.branch)) {
    throw new ActionsSecretError("The branch to read is not a valid name.");
  }

  const response = await call(
    fetcher,
    token,
    "GET",
    `${repositoryUrl(input.owner, input.name)}/commits/${encodeURIComponent(input.branch)}`,
  );
  if (!response.ok) throw refused(response, "read the newest commit");

  const found = z
    .object({ sha: z.string().regex(/^[0-9a-f]{40}$/) })
    .safeParse(await response.json().catch(() => null));
  if (!found.success) throw new ActionsSecretError("GitHub's newest commit could not be read. Try again.");

  return found.data.sha;
}

/** The names of the repository's Actions secrets. GitHub never sends values, and none is read here. */
export async function listActionsSecretNames(
  input: { owner: string; name: string },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const base = repositoryUrl(input.owner, input.name);
  const names: string[] = [];

  // 100 a page; an app holds a dozen, so a few pages is far more than enough.
  for (let page = 1; page <= 5; page++) {
    const response = await call(fetcher, token, "GET", `${base}/actions/secrets?per_page=100&page=${page}`);
    if (!response.ok) throw refused(response, "list the secrets");

    const found = z
      .object({ total_count: z.number().int(), secrets: z.array(z.object({ name: z.string() })) })
      .safeParse(await response.json().catch(() => null));
    if (!found.success) throw new ActionsSecretError("GitHub's list of secrets could not be read. Try again.");

    names.push(...found.data.secrets.map((secret) => secret.name));
    if (names.length >= found.data.total_count || found.data.secrets.length < 100) break;
  }

  return names;
}

/** How the newest run of a workflow stands: null when it never ran. */
export async function latestWorkflowRun(
  input: { owner: string; name: string; workflow: string },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<{ status: string; conclusion: string | null } | null> {
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(input.workflow)) {
    throw new ActionsSecretError(`"${input.workflow.slice(0, 60)}" is not a workflow file name.`);
  }

  const response = await call(
    fetcher,
    token,
    "GET",
    `${repositoryUrl(input.owner, input.name)}/actions/workflows/${input.workflow}/runs?per_page=1`,
  );
  if (!response.ok) throw refused(response, `read the runs of ${input.workflow}`);

  const found = z
    .object({
      workflow_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })),
    })
    .safeParse(await response.json().catch(() => null));
  if (!found.success) throw new ActionsSecretError("GitHub's list of runs could not be read. Try again.");

  return found.data.workflow_runs[0] ?? null;
}
