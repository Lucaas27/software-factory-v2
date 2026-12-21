import { z } from "zod";

// Creates a new app's Expo project with the factory's Expo token, the way `npx eas-cli init` does (eas-cli 28.5.0's
// AppQuery.byFullName and AppMutation.createApp, checked 2026-12-21). Errors are fixed sentences: never the token,
// and never what Expo said, which can repeat the request.

const endpoint = "https://api.expo.dev/graphql";
const timeoutMs = 30_000;

export class ExpoProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpoProjectError";
  }
}

export type ExpoProject = { owner: string; projectId: string };

const notUnderstood = "Expo's answer was not understood.";

const actorQuery = `query Actor {
  meActor {
    __typename
    accounts { id name }
    ... on User { primaryAccount { id name } }
    ... on SSOUser { primaryAccount { id name } }
  }
}`;
const findQuery = "query AppByFullName($fullName: String!) { app { byFullName(fullName: $fullName) { id } } }";
const createMutation = "mutation CreateApp($appInput: AppInput!) { app { createApp(appInput: $appInput) { id } } }";

const account = z.object({ id: z.string().min(1), name: z.string().min(1) });
const actorAnswer = z.object({
  data: z.object({
    meActor: z.object({ accounts: z.array(account), primaryAccount: account.nullish() }),
  }),
});
const errors = z.array(z.object({ extensions: z.object({ errorCode: z.string().optional() }).nullish() })).optional();
const findAnswer = z.object({
  data: z.object({ app: z.object({ byFullName: z.object({ id: z.string().min(1) }).nullish() }) }).nullish(),
  errors,
});
const createAnswer = z.object({
  data: z.object({ app: z.object({ createApp: z.object({ id: z.string().min(1) }) }) }),
});

export function expoProject(options: { token: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch;

  async function ask(query: string, variables: Record<string, unknown>): Promise<unknown> {
    let response: Response;

    try {
      response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ExpoProjectError("Expo could not be reached.");
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);

      throw new ExpoProjectError(`Expo refused the token's request (status ${response.status}).`);
    }

    try {
      return await response.json();
    } catch {
      throw new ExpoProjectError(notUnderstood);
    }
  }

  return {
    /** The project named `slug` on the token's account, created when it does not exist yet. */
    async ensure(slug: string): Promise<ExpoProject> {
      const actor = actorAnswer.safeParse(await ask(actorQuery, {}));

      if (!actor.success) {
        throw new ExpoProjectError(notUnderstood);
      }

      const { accounts, primaryAccount } = actor.data.data.meActor;
      // A robot belongs to one account. A person's token picks their own, as eas-cli does when nothing is chosen.
      const owner = primaryAccount ?? (accounts.length === 1 ? accounts[0] : undefined);

      if (!owner) {
        throw new ExpoProjectError("The Expo token does not belong to exactly one account.");
      }

      const found = findAnswer.safeParse(await ask(findQuery, { fullName: `@${owner.name}/${slug}` }));

      if (!found.success) {
        throw new ExpoProjectError(notUnderstood);
      }

      const existing = found.data.data?.app.byFullName?.id;

      if (existing) {
        return { owner: owner.name, projectId: existing };
      }

      // Only "not found" means there is none; anything else is an error to stop on, not a reason to create one.
      const missing = found.data.errors?.every((error) => error.extensions?.errorCode === "EXPERIENCE_NOT_FOUND");

      if (found.data.errors?.length && !missing) {
        throw new ExpoProjectError("Expo did not say whether the project exists.");
      }

      const created = createAnswer.safeParse(
        await ask(createMutation, { appInput: { accountId: owner.id, projectName: slug } }),
      );

      if (!created.success) {
        throw new ExpoProjectError("Expo did not create the project. The token may not be allowed to create one.");
      }

      return { owner: owner.name, projectId: created.data.data.app.createApp.id };
    },
  };
}
