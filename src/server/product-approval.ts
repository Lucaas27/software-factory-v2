import { join } from "node:path";
import { NEW_PROJECT_ID, type ProjectRepository } from "../goals/new-project.ts";
import { designMissing, designProblem, type GoalPlan, ProductApprovalError, productProblem } from "../goals/plan.ts";
import { readAppPlaybook } from "../playbook/files.ts";
import { type ExpoProject, ExpoProjectError, expoProject } from "../releases/expo-project.ts";
import { CommitError, type CommitInput, commitFiles } from "../scm/github-commit.ts";
import { createGitHubRepository, RepositoryCreationError } from "../scm/github-create.ts";
import {
  ActionsSecretError,
  dispatchWorkflow,
  putActionsSecrets,
  WorkflowNotFoundError,
} from "../scm/github-secrets.ts";
import type { AppReleaseStore } from "../storage/app-releases.ts";
import type { AuditRecord } from "../storage/audit.ts";
import type { DesignStore } from "../storage/designs.ts";
import { GoalNotFoundError, GoalStateError, type GoalStore } from "../storage/goals.ts";
import type { LeadStore } from "../storage/lead.ts";
import type { RepositoryStore } from "../storage/repositories.ts";
import {
  actionsSecretNames,
  missingSharedSecrets,
  requiredSharedSecrets,
  sharedSecretLabel,
  sharedSecretNames,
  type TokenName,
  type TokenStore,
  webOnlySharedSecrets,
} from "../storage/tokens.ts";
import { appDisplayName, bundleId, renderTemplate, slugOf } from "./app-template.ts";

// The one way a product is approved, from Slack or the dashboard. Only the owner reaches it: the lead's decisions
// never call it.

/** What an approval makes on GitHub, with the tokens read when it is made. */
export type ProductProjects = {
  create(repository: ProjectRepository): Promise<{ owner: string; name: string; defaultBranch: string }>;
  commit(input: CommitInput): Promise<{ sha: string }>;
  /** What a new product's app needs besides its repository. Without it a new product gets only the design. */
  app?: ProductApp;
};

type Repo = { owner: string; name: string };

/** What a new product's app needs. Secrets and the owner's GitHub token are read when called, never kept. */
export type ProductApp = {
  shared: { missing(needed?: readonly TokenName[]): TokenName[]; read(name: TokenName): string | undefined };
  /** The scopes GitHub lists for the owner's token (x-oauth-scopes), or undefined when it lists none. */
  scopes(): Promise<string[] | undefined>;
  appFiles(
    input: Repo & { displayName: string; web: boolean; mobile: boolean; expo?: ExpoProject },
  ): Promise<CommitInput["files"]>;
  putSecrets(input: Repo & { secrets: Record<string, string> }): Promise<void>;
  dispatch(input: Repo & { workflow: string; ref: string }): Promise<void>;
  /** The phone app's Expo project, made with the shared Expo token when it does not exist yet. */
  expoProject?(slug: string): Promise<ExpoProject>;
  /** The rules for jobs in app repositories. */
  playbook(): Promise<string>;
};

export type ProductApprovalDeps = {
  goals: Pick<GoalStore, "get" | "latestPlan" | "assertApprovable" | "assignRepository" | "approvePhases" | "rename">;
  designs: Pick<DesignStore, "files" | "remove">;
  repositories: Pick<RepositoryStore, "get" | "ensure" | "setDeliveryMode" | "setPlaybook">;
  lead: Pick<LeadStore, "setRepository">;
  /** Marks a new product's repository as an app, so its merges are followed and told to Slack. */
  apps?: Pick<AppReleaseStore, "markApp">;
  log(entry: AuditRecord): void;
  createRepository: ProductProjects["create"];
  commit: ProductProjects["commit"];
  /** Set, a new product starts from the app template; unset, it gets the design only. */
  app?: ProductApp;
  /** How a retry waits; tests pass one that does not. */
  wait?: (ms: number) => Promise<void>;
};

/**
 * The app a new product starts with. The IDs are what the owner types into App Store Connect. `warning` is there when
 * staging did not start, `expoWarning` when the phone app's Expo project could not be made.
 */
export type ApprovedApp = {
  displayName: string;
  bundleId: string;
  stagingBundleId: string;
  expoProject?: ExpoProject;
  warning?: string;
  expoWarning?: string;
  /** Set when the iOS signing setup could not be started. */
  signingWarning?: string;
};

export type Approved = {
  goalIds: string[];
  repository?: { owner: string; name: string };
  designBranch?: string;
  app?: ApprovedApp;
};

type SharedName = (typeof sharedSecretNames)[number];

const message = "docs: add the approved design";
const appMessage = "feat: start the app from the template and add the approved design";
const signInAgain = "Sign out, sign in with GitHub again, then approve.";
// Goals being approved in this process. Slack handles taps side by side and each tap is a new event, so a second
// tap would otherwise create the repository or commit the design twice.
const approving = new Set<string>();

/**
 * Approves a product's brief and goals. A new product gets its repository, public with the lead on, and the design
 * committed to `design/`; an existing repository gets the design committed to `design/` on its default branch too.
 * The stored design is deleted last, once the goals exist. A retry after a failure carries on from the repository
 * already created.
 */
export async function approveProduct(deps: ProductApprovalDeps, goalId: string, plan: GoalPlan): Promise<Approved> {
  if (approving.has(goalId)) {
    throw new ProductApprovalError("This is already being approved.");
  }

  approving.add(goalId);

  try {
    return await approve(deps, goalId, plan);
  } finally {
    approving.delete(goalId);
  }
}

async function approve(deps: ProductApprovalDeps, goalId: string, plan: GoalPlan): Promise<Approved> {
  const goal = deps.goals.get(goalId);

  if (!goal) {
    throw new GoalNotFoundError();
  }

  deps.goals.assertApprovable(goalId);
  // The version sealed with the plan being approved: an older one the owner was not shown is never committed.
  const version = goal.design ? (deps.goals.latestPlan(goalId)?.designVersion ?? null) : null;

  if (goal.design === "new" && version === null) {
    throw new ProductApprovalError(designMissing);
  }

  // Checked here as the goals will check it, so nothing is made on GitHub for a plan they would refuse.
  const designed = goal.design === "new" || version !== null;
  const problem = designed ? designProblem(plan, goal.newProject === true) : productProblem(plan);

  if (problem) {
    throw new GoalStateError(problem);
  }

  // A new product also gets the app template; anything it needs is checked before anything is created.
  const app = goal.design === "new" ? deps.app : undefined;

  // The plan's name wins: the goal's title is the first line of the request, which can be a whole sentence.
  const productName = plan.repository?.displayName ?? goal.title;

  if (app) {
    await checkBeforeCreating(app, productName, plan.repository?.name, plan.repository?.mobile !== false);
  }

  if (productName !== goal.title) {
    deps.goals.rename(goalId, productName);
  }

  let repositoryId = goal.repositoryId;
  let designBranch: string | undefined;

  if (repositoryId === NEW_PROJECT_ID) {
    // A new product is public, whatever the plan says (owner, 2026-12-17).
    const created = await deps.createRepository({ ...plan.repository!, private: false });
    const repository = deps.repositories.ensure({ provider: "github", ...created });
    deps.repositories.setDeliveryMode(repository.id, "auto_merge");
    deps.lead.setRepository(repository.id, { enabled: true });
    // Saved before the commit, so a retry after a failure does not try to create the repository again.
    deps.goals.assignRepository(goalId, repository.id);
    repositoryId = repository.id;
    deps.log({
      action: "repository.created",
      summary: `Created ${created.owner}/${created.name} on GitHub for "${goal.title}"`,
      repositoryId,
    });
  }

  const repository = deps.repositories.get(repositoryId);

  if (!repository) {
    throw new ProductApprovalError("The goal's repository is no longer connected. Connect it again, then approve.");
  }

  let started: ApprovedApp | undefined;

  if (version !== null) {
    if (repository.provider !== "github") {
      throw new ProductApprovalError("A design can only be added to a GitHub repository.");
    }

    const designFiles = deps.designs
      .files(goalId, version)
      .map((file) => ({ path: `design/${file.path}`, bytes: file.bytes }));
    const branch = repository.defaultBranch;
    let files = designFiles;

    if (app) {
      const where = { owner: repository.owner, name: repository.name };
      const displayName = appDisplayName(productName);
      const mobile = plan.repository?.mobile !== false;
      // Before the commit, so the first merge is followed too. Marking again on a retry changes nothing.
      deps.apps?.markApp(repositoryId, { phone: mobile });
      const expo = mobile ? await makeExpoProject(app, where.name) : {};
      const template = await app.appFiles({
        ...where,
        displayName,
        web: plan.repository?.web === true,
        mobile,
        ...(expo.project ? { expo: expo.project } : {}),
      });
      deps.repositories.setPlaybook(repositoryId, await app.playbook());
      await copySecrets(deps, app, where, repositoryId);
      // The design comes last and wins: a template path under design/ is dropped.
      const taken = new Set(designFiles.map((file) => file.path));
      files = [...template.filter((file) => !taken.has(file.path)), ...designFiles];
      started = {
        displayName,
        bundleId: bundleId(where.owner, where.name),
        stagingBundleId: `${bundleId(where.owner, where.name)}.staging`,
        ...(expo.project ? { expoProject: expo.project } : {}),
        ...(expo.warning ? { expoWarning: expo.warning } : {}),
      };
    }

    try {
      // Straight onto the default branch: goal 1 is built from it, and a pull request nobody merges would leave
      // it without the design.
      await deps.commit({
        owner: repository.owner,
        name: repository.name,
        branch,
        files,
        message: app ? appMessage : message,
      });
    } catch (error) {
      if (error instanceof CommitError) {
        throw new ProductApprovalError(
          `GitHub refused the commit to ${branch}, so nothing was approved. ${error.message}`,
        );
      }
      throw error;
    }

    designBranch = branch;

    if (app && started) {
      const where = { owner: repository.owner, name: repository.name };
      const warning = await startStaging(app, where, branch, deps.wait);

      if (warning) {
        started = { ...started, warning };
      }

      // With the key already saved, the phone app's signing is made now; otherwise saving the key starts it.
      if (plan.repository?.mobile !== false && hasAppleKey(app)) {
        const signingWarning = await startSigning(app, where, branch);

        if (signingWarning) {
          started = { ...started, signingWarning };
        }
      }
    }
  }

  const goalIds = deps.goals.approvePhases(goalId, plan);
  deps.log({
    action: "goal.approved",
    summary: `Approved the product "${goal.title}": ${goalIds.length} goals`,
    repositoryId,
  });

  // Last: the goals read the design to know the first one checks the look.
  if (goal.design) {
    deps.designs.remove(goalId);
  }

  return {
    goalIds,
    ...(goal.design === "new"
      ? { repository: { owner: repository.owner, name: repository.name } }
      : designBranch
        ? { designBranch }
        : {}),
    ...(started ? { app: started } : {}),
  };
}

/**
 * The phone app's Expo project, named by the slug the template gives the app. A failure is a note for the owner, not a
 * refusal: the app works without it until the first phone build, and the owner can still make it by hand.
 */
async function makeExpoProject(app: ProductApp, name: string): Promise<{ project?: ExpoProject; warning?: string }> {
  if (!app.expoProject) {
    return {};
  }

  try {
    return { project: await app.expoProject(slugOf(name)) };
  } catch (error) {
    // An ExpoProjectError's words never hold the token; anything else is not repeated.
    return { warning: error instanceof ExpoProjectError ? error.message : "Expo did not answer." };
  }
}

/** Everything a new product's app needs is checked here, before the first call that creates anything. */
async function checkBeforeCreating(
  app: ProductApp,
  title: string,
  repositoryName: string | undefined,
  phone: boolean,
): Promise<void> {
  // A web-only product has no Expo build to make, so it does not need the Expo token.
  const missing = app.shared
    .missing(phone ? requiredSharedSecrets : webOnlySharedSecrets)
    .filter((name): name is SharedName => sharedSecretNames.includes(name as SharedName));

  if (missing.length > 0) {
    const labels = missing.map((name) => `the ${sharedSecretLabel(name)}`).join(" and ");
    throw new ProductApprovalError(`Add ${labels} in Settings → Shared by every app, then approve.`);
  }

  // The name and IDs are worked out here, so a title the app cannot carry stops the approval before a repository exists.
  try {
    appDisplayName(title);
    bundleId("owner", repositoryName ?? "app");
  } catch {
    throw new ProductApprovalError(
      "The product's name is too long or empty for the app (up to 100 characters on one line). Reply in the design's thread with a shorter name, then approve the new version.",
    );
  }

  let scopes: string[] | undefined;

  try {
    scopes = await app.scopes();
  } catch (error) {
    if (error instanceof ProductApprovalError) throw error;
    throw new ProductApprovalError("GitHub could not be reached to check its permissions. Try again.");
  }

  // A fine-grained token lists no scopes; GitHub then decides at the first call that needs one.
  if (scopes && !(scopes.includes("repo") && scopes.includes("workflow"))) {
    throw new ProductApprovalError(`GitHub's token for this account cannot change workflows. ${signInAgain}`);
  }
}

/** The shared secrets that are set, under the names the app repository's workflows read them by. */
function setSharedSecrets(app: Pick<ProductApp, "shared">): Record<string, string> {
  const secrets: Record<string, string> = {};

  for (const name of sharedSecretNames) {
    const value = app.shared.read(name);

    if (value !== undefined) {
      secrets[actionsSecretNames[name]] = value;
    }
  }

  return secrets;
}

/** Puts every shared secret that is set into the app repository. A put overwrites, so a retry sends them all again. */
async function copySecrets(deps: ProductApprovalDeps, app: ProductApp, where: Repo, repositoryId: string) {
  const secrets = setSharedSecrets(app);

  try {
    await app.putSecrets({ ...where, secrets });
  } catch (error) {
    if (error instanceof ActionsSecretError) {
      throw new ProductApprovalError(
        `${error.message} Nothing was approved. Approve again to carry on from ${where.owner}/${where.name}.`,
      );
    }
    throw error;
  }

  deps.log({
    action: "app.secrets_copied",
    summary: `Copied ${Object.keys(secrets).join(", ")} into ${where.owner}/${where.name}'s Actions secrets`,
    repositoryId,
  });
}

export type SecretsCopied = {
  copied: string[];
  /** Where it failed and why, in words that carry no secret. */
  failed: { repository: string; reason: string }[];
  /** Set when saving the App Store Connect key started the iOS signing setup in the phone apps. */
  signing?: { started: string[]; failed: { repository: string; reason: string }[] };
};

const appleKeyNames = ["app_store_connect_key", "app_store_connect_key_id", "app_store_connect_issuer"] as const;
const signingWorkflow = "setup-signing.yml";

/** The App Store Connect key is whole: the signing setup can sign in to Apple with it. */
function hasAppleKey(app: Pick<ProductApp, "shared">): boolean {
  return appleKeyNames.every((name) => app.shared.read(name) !== undefined);
}

/** A failure is a note in words that carry no secret, never a refusal: signing can be started by hand from GitHub. */
async function startSigning(app: Pick<ProductApp, "dispatch">, where: Repo, ref: string): Promise<string | undefined> {
  try {
    await app.dispatch({ ...where, workflow: signingWorkflow, ref });
    return undefined;
  } catch (error) {
    return error instanceof ActionsSecretError ? error.message : "GitHub did not answer.";
  }
}

/**
 * Saving a shared secret in Settings sends the ones that are set to every app repository, so a key entered after a
 * product exists reaches it. One repository failing does not stop the others, and nothing here undoes the save.
 */
export async function copySharedSecretsToApps(deps: {
  app: Pick<ProductApp, "shared" | "putSecrets"> & Partial<Pick<ProductApp, "dispatch">>;
  apps: Pick<AppReleaseStore, "appRepositories">;
  /** The secret just saved. A part of the App Store Connect key also starts the iOS signing setup. */
  saved?: TokenName;
}): Promise<SecretsCopied> {
  const secrets = setSharedSecrets(deps.app);
  const result: SecretsCopied = { copied: [], failed: [] };

  if (Object.keys(secrets).length === 0) {
    return result;
  }

  const dispatch = deps.app.dispatch;
  const signing =
    dispatch && deps.saved && (appleKeyNames as readonly string[]).includes(deps.saved) && hasAppleKey(deps.app)
      ? { started: [] as string[], failed: [] as { repository: string; reason: string }[] }
      : undefined;

  for (const { owner, name, defaultBranch, phone } of deps.apps.appRepositories()) {
    try {
      await deps.app.putSecrets({ owner, name, secrets });
      result.copied.push(`${owner}/${name}`);

      // Only once its secrets are there: the workflow reads them.
      if (signing && dispatch && phone !== false) {
        const failed = await startSigning({ dispatch }, { owner, name }, defaultBranch);

        if (failed) {
          signing.failed.push({ repository: `${owner}/${name}`, reason: failed });
        } else {
          signing.started.push(`${owner}/${name}`);
        }
      }
    } catch (error) {
      // An ActionsSecretError's words never hold a value; anything else is not repeated.
      result.failed.push({
        repository: `${owner}/${name}`,
        reason: error instanceof ActionsSecretError ? error.message : "GitHub did not answer.",
      });
    }
  }

  return signing ? { ...result, signing } : result;
}

// GitHub can answer 404 for a workflow in a commit it made seconds ago, until it has read the commit's files.
const stagingRetryMs = [2_000, 5_000, 10_000, 20_000];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Starts the staging setup. A failure is a warning for the owner, not a refusal: the files are already committed. */
async function startStaging(
  app: ProductApp,
  where: Repo,
  ref: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      await app.dispatch({ ...where, workflow: "setup-staging.yml", ref });
      return undefined;
    } catch (error) {
      if (error instanceof WorkflowNotFoundError && attempt < stagingRetryMs.length) {
        await wait(stagingRetryMs[attempt]!);
        continue;
      }
      const reason = error instanceof ActionsSecretError ? error.message : "GitHub did not answer.";
      return `${reason} Start "setup-staging" from the Actions tab of ${where.owner}/${where.name} on GitHub.`;
    }
  }
}

/** The GitHub calls an approval makes. Tokens are read for each call, so one saved in Settings works at once. */
export function githubProjects(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch): ProductProjects {
  // The signed-in account owns a new product's repository; publishing goes through the token jobs push with.
  const publishing = () => {
    const token = tokens.read("github_publish");

    if (!token) {
      throw new CommitError("Sign out and sign in with GitHub again, then approve.");
    }

    return token;
  };

  return {
    create: async (repository) => {
      const token = tokens.read("github_account");

      if (!token) {
        throw new RepositoryCreationError("Sign out and sign in with GitHub again, then approve.");
      }

      return createGitHubRepository(repository, token, fetcher);
    },
    commit: async (input) => commitFiles(input, publishing(), fetcher),
    app: githubApp(tokens, fetcher),
  };
}

/** The owner's token, from signing in with GitHub. It needs `repo` and `workflow`. */
export function accountToken(tokens: Pick<TokenStore, "read">): string {
  const token = tokens.read("github_account");

  if (!token) {
    throw new ActionsSecretError(`GitHub has no sign-in for this account. ${signInAgain}`);
  }

  return token;
}

/** The template, secrets and workflow calls for a new product's app. */
export function githubApp(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch): ProductApp {
  return {
    shared: { missing: (needed) => missingSharedSecrets(tokens, needed), read: (name) => tokens.read(name) },
    scopes: async () => {
      const token = tokens.read("github_account");

      if (!token) {
        throw new ProductApprovalError(`GitHub has no sign-in for this account. ${signInAgain}`);
      }

      let response: Response;

      try {
        response = await fetcher("https://api.github.com/user", {
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
          },
        });
      } catch {
        throw new ProductApprovalError("GitHub could not be reached to check its permissions. Try again.");
      }

      if (response.status === 401) {
        throw new ProductApprovalError(`GitHub did not accept the token for this account. ${signInAgain}`);
      }

      // Only a 2xx without the header is a fine-grained token; anything else is not an answer.
      if (!response.ok) {
        throw new ProductApprovalError("GitHub could not be reached to check its permissions. Try again.");
      }

      const header = response.headers.get("x-oauth-scopes");
      return header === null ? undefined : header.split(/[\s,]+/).filter(Boolean);
    },
    appFiles: (input) => renderTemplate({ directory: join(process.cwd(), "templates", "app"), ...input }),
    putSecrets: (input) =>
      putActionsSecrets(
        { owner: input.owner, name: input.name, secrets: input.secrets },
        accountToken(tokens),
        fetcher,
      ),
    dispatch: (input) => dispatchWorkflow(input, accountToken(tokens), fetcher),
    expoProject: (slug) => {
      const token = tokens.read("expo");

      if (!token) {
        throw new ExpoProjectError("The Expo token is not set.");
      }

      return expoProject({ token, fetcher }).ensure(slug);
    },
    playbook: () => readAppPlaybook(join(process.cwd(), "playbook")),
  };
}
