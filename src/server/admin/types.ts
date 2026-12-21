import type { z } from "zod";
import type { AgentSignIns } from "../../agents/sign-in.ts";
import type { DeliveryMode } from "../../delivery/policy.ts";
import type { StoredDelivery } from "../../delivery/report.ts";
import type { GoalIssue } from "../../goals/plan.ts";
import type { agentChoice, Job, JobInput, JobPage, JobWaitsFor, listJobsInput } from "../../jobs/model.ts";
import type { PlaybookDocument } from "../../playbook/files.ts";
import type { StoredNote } from "../../progress/notes.ts";
import type { ProofSummary } from "../../proofs/model.ts";
import type { ChecklistItem } from "../../releases/app-checklist.ts";
import type { Repository, RepositoryInput } from "../../repositories/model.ts";
import type { ScmIssuePage } from "../../scm/index.ts";
import type { JobEnvironmentInput } from "../../secrets/env.ts";
import type { SourceTarget, SourceView } from "../../source/browse.ts";
import type { AgentModelStore } from "../../storage/agent-models.ts";
import type { AppReleaseStore } from "../../storage/app-releases.ts";
import type { AuditEntry, AuditRecord, AuditStore } from "../../storage/audit.ts";
import type { ConnectionStore, ToolInfo } from "../../storage/connections.ts";
import type { Decision, personEntry } from "../../storage/decisions.ts";
import type { DesignStore } from "../../storage/designs.ts";
import type { Goal, GoalJob, GoalMessage, GoalStore, GoalSummary, goalInput, StoredPlan } from "../../storage/goals.ts";
import type { JobStore, LatestJobAttempt, ReviewNote, StoredQuestion, UsageSummary } from "../../storage/jobs.ts";
import type { LeadStore } from "../../storage/lead.ts";
import type { Release, ReleaseCandidate } from "../../storage/releases.ts";
import type { RepositorySecretStore } from "../../storage/repository-secrets.ts";
import type { SettingsStore } from "../../storage/settings.ts";
import type { SignInStore } from "../../storage/sign-ins.ts";
import type { TokenName, TokenStatus } from "../../storage/tokens.ts";
import type { WorkerCredentialStore } from "../../workers/credentials.ts";
import type { AppOverview, CloudflareFacts } from "../app-overview.ts";
import type { FactoryInfo } from "../factory-info.ts";
import type { ProductProjects, SecretsCopied } from "../product-approval.ts";

type AdminAuth = {
  authenticate(request: Request): unknown | null;
  hasTrustedOrigin(request: Request): boolean;
};

type AdminJobs = {
  awaitingMerge(ids: readonly string[]): Set<string>;
  parkedIds(ids: readonly string[]): Set<string>;
  withLeadIds(ids: readonly string[]): Set<string>;
  leadActivity(ids: readonly string[]): Map<string, "queued" | "running">;
  updatedTimes(ids: readonly string[]): Map<string, string>;
  setAgent: JobStore["setAgent"];
  get(id: string): Job | null;
  list(input?: z.input<typeof listJobsInput>): JobPage;
  latestAttempt(id: string): LatestJobAttempt | null;
  deliveries(id: string): StoredDelivery[];
  notes(id: string): StoredNote[];
  usageSummary(days: number, repositoryId?: string): UsageSummary;
  proofs(id: string): ProofSummary[];
  proof(jobId: string, id: string): { type: string; bytes: Uint8Array } | null;
  question(id: string): StoredQuestion | null;
  questionCount(id: string, generation: number): number;
  reviewNotes(id: string): ReviewNote[];
  sendBack(id: string, expectedVersion: number, feedback: string, options?: { startOver?: boolean }): Job;
  redeliver(id: string, expectedVersion: number): Job;
  mergeable(id: string): boolean;
  approveMerge(id: string, expectedVersion: number): Job;
  awaitsAnswer(id: string): boolean;
  answer(id: string, text: string): StoredQuestion;
  createIdempotent(
    input: JobInput,
    requestId: string,
    environment?: JobEnvironmentInput,
  ): { job: Job; created: boolean };
  environmentNames(id: string): string[];
  setEnvironment(id: string, environment: JobEnvironmentInput): string[];
  waitsFor(ids: readonly string[]): Map<string, JobWaitsFor[]>;
  setDependencies(id: string, dependsOn: readonly string[]): string[];
  dropDependency(id: string, dependencyId: string): void;
  conflicting(ids: readonly string[]): Map<string, number>;
  fixConflicts(id: string, expectedVersion: number): Job;
  setArchived(id: string, archived: boolean): void;
  archiveDone(repositoryId?: string): number;
  heldIds(ids: readonly string[]): Set<string>;
  release(id: string): boolean;
  delete(id: string): void;
  jobsForIssues(repositoryId: string, provider: "github", issueIds: readonly string[]): Map<string, string>;
  create(input: JobInput): { job: Job; imported: boolean };
  transitionManually(
    id: string,
    expectedVersion: number,
    next: Job["state"],
    options?: { retryAnyway?: boolean; startOver?: boolean },
  ): Job;
};

type AdminRepositories = {
  remove(id: string): void;
  get(id: string): Repository | null;
  find(input: RepositoryInput): Repository | null;
  setEnabled(id: string, enabled: boolean): Repository;
  setAutoRelease(id: string, autoRelease: boolean): Repository;
  setChecks(id: string, checks: readonly string[]): Repository;
  setPlaybook(id: string, playbook: string): Repository;
  ensure(input: RepositoryInput): Repository;
  setDeliveryMode(id: string, mode: DeliveryMode | null): Repository;
  listPage(input: { limit?: number; cursor?: string }): { repositories: Repository[]; nextCursor: string | null };
};

type IssueReader = { listOpenIssues(owner: string, repository: string): Promise<ScmIssuePage> };
type AdminTokens = {
  list(): TokenStatus[];
  set(name: TokenName, value: string): TokenStatus;
  remove(name: TokenName): TokenStatus;
};

type AdminAudit = {
  record(entry: AuditRecord): void;
  timeline(input: { limit?: number; before?: number; repositoryId?: string }): AuditEntry[];
  page: AuditStore["page"];
};

type AdminGoals = {
  get: GoalStore["get"];
  setAgent: GoalStore["setAgent"];
  setPlanner(id: string, choice: z.input<typeof agentChoice> | null): void;
  create(input: z.input<typeof goalInput>, now?: number, issues?: readonly GoalIssue[]): Goal;
  issuesOf: GoalStore["issuesOf"];
  list(input: { repositoryId?: string; archived?: boolean }): GoalSummary[];
  setArchived(id: string, archived: boolean): void;
  summary(id: string): GoalSummary | null;
  latestPlan(id: string): StoredPlan | null;
  messages(id: string, after?: number): GoalMessage[];
  jobsOf(id: string): GoalJob[];
  writePlan: GoalStore["writePlan"];
  assertApprovable: GoalStore["assertApprovable"];
  assignRepository: GoalStore["assignRepository"];
  rename: GoalStore["rename"];
  say(id: string, text: string): { message: GoalMessage; replanning: boolean };
  approve(id: string, plan: unknown, options?: { held?: boolean; replaced?: number[] }): string[];
  cancel(id: string): Goal;
  approvePhases(id: string, plan: unknown): string[];
  startPhase(id: string): void;
  detail: GoalStore["detail"];
};

type AdminDecisions = {
  list(input: { repositoryId?: string; archived?: boolean; limit?: number }): Decision[];
  get(id: number): Decision | null;
  add(input: z.input<typeof personEntry>): Decision;
  setArchived(id: number, archived: boolean): Decision | null;
};

type AdminSource = {
  view(target: SourceTarget, input: { branch?: string | null; path?: string | null }): Promise<SourceView>;
};

type AdminReleases = {
  candidates(repositoryId: string): ReleaseCandidate[];
  history(repositoryId: string, limit?: number): Release[];
  last(repositoryId: string): Release | null;
  record(input: {
    repositoryId: string;
    version: string;
    notes: string;
    url: string | null;
    jobIds: string[];
  }): Release;
};

type ReleasePublisher = {
  merged(owner: string, name: string, number: number): Promise<boolean>;
  create(
    owner: string,
    name: string,
    input: { tag: string; target: string; title: string; notes: string },
  ): Promise<string | null>;
};

export type Dependencies = {
  auth: AdminAuth;
  jobs: AdminJobs;
  repositories: AdminRepositories;
  workers: WorkerCredentialStore;
  // Variables every job of a repository gets. Absent in tests that do not need them.
  repositorySecrets?: Pick<RepositorySecretStore, "names" | "protections" | "set" | "remove">;
  settings: SettingsStore;
  // Outside services jobs may use. Absent in tests that do not need them.
  connections?: Pick<
    ConnectionStore,
    | "list"
    | "add"
    | "find"
    | "get"
    | "remove"
    | "saveTools"
    | "setAllowChanges"
    | "secret"
    | "forRepository"
    | "setForRepository"
    | "calls"
  >;
  // Whether one may be added: sign-in is on and agents run as their own user.
  connectionsAllowed?: boolean;
  // Browser sign-ins of connections. Absent in tests that do not need them.
  signIns?: SignInStore;
  // The address the factory is reached on, which a service sends the browser back to.
  publicOrigin?: string;
  // Reaches authorization servers. Tests answer for it.
  oauthFetcher?: typeof fetch;
  // Asks a server which tools it has. Tests answer for it.
  listTools?: (server: { url: string; token: string | null }) => Promise<ToolInfo[]>;
  // Reads open issues from GitHub. Absent (or a getter returning null) when no read token is set.
  githubIssues?: IssueReader | (() => IssueReader | null) | null;
  // Tokens entered in Settings. Absent where the server keeps tokens only in its environment.
  tokens?: AdminTokens;
  // Marks an approved product's repository as an app. Absent in tests that do not need it.
  appReleases?: Pick<AppReleaseStore, "markApp">;
  // The setup checklist of an app repository, checked against GitHub. Absent where no app can exist.
  checklist?: {
    isApp(repositoryId: string): boolean;
    run(repository: { id: string; owner: string; name: string; defaultBranch: string }): Promise<ChecklistItem[]>;
  };
  // Where each app lives and what the factory knows about it. Absent where no app can exist.
  apps?: { overview(): Promise<{ apps: AppOverview[]; cloudflare: CloudflareFacts }> };
  // Sends the shared secrets that are set to every app repository. Absent where no app can exist.
  copySharedSecrets?: (saved?: TokenName) => Promise<SecretsCopied>;
  // The audit timeline. Absent in tests that do not need it.
  audit?: AdminAudit;
  // The playbooks that ship with the factory, for the Playbooks page.
  builtInPlaybooks?: () => Promise<PlaybookDocument[]>;
  // Goals and their plans. Absent in tests that do not need them.
  goals?: AdminGoals;
  // The Slack chat. Absent in tests that do not need it.
  slack?: {
    owner(): string | null;
    setOwner(owner: string | null): void;
    problem(): string | null;
    /** Sends the owner a test message. Resolves to Slack's short word for what is wrong, or null. */
    test(): Promise<string | null>;
  };
  // The lead agent. Absent in tests that do not need it.
  lead?: Pick<
    LeadStore,
    | "settings"
    | "setSettings"
    | "runsLeftToday"
    | "standDown"
    | "setRepository"
    | "waiting"
    | "item"
    | "allow"
    | "reply"
    | "handOver"
    | "decisions"
  >;
  // Signs Codex and Copilot in on this machine. Absent where jobs do not run here.
  agents?: Pick<AgentSignIns, "status" | "start" | "cancel" | "signOut">;
  // Creates a repository for a new project on the signed-in person's account, and adds an approved design to one.
  // Absent where that is not possible.
  projects?: ProductProjects;
  // Goals' design versions, shown to the owner until approval. Absent in tests that do not need them.
  designs?: Pick<DesignStore, "file" | "latest" | "files" | "remove">;
  // Decisions and notes for the Reference page. Absent in tests that do not need them.
  decisions?: AdminDecisions;
  // Read-only file browser over the local worker's checkouts. Absent where no worker shares this machine.
  source?: AdminSource;
  // Releases cut from merged jobs. The publisher is null when no GitHub publish token is set.
  releases?: AdminReleases;
  releasePublisher?: () => ReleasePublisher | null;
  agentModels?: Pick<AgentModelStore, "list" | "defaults" | "setDefault">;
  limits?: { list(): unknown[] };
  // How big the database file is. Absent in tests that do not need it.
  storageSize?: () => { bytes: number; freeBytes: number };
  // Which commit the dashboard and the worker run, for GET /api/v1/info.
  info?: () => FactoryInfo;
  isIdempotencyConflict(error: unknown): boolean;
};

export type AdminAction =
  | "listJobs"
  | "getJob"
  | "getJobHandoff"
  | "getJobReview"
  | "sendBackJob"
  | "redeliverJob"
  | "approveJob"
  | "setJobState"
  | "createJob"
  | "getJobEnvironment"
  | "getJobNotes"
  | "getUsage"
  | "listJobProofs"
  | "getJobProof"
  | "getDesignPage"
  | "getJobQuestion"
  | "answerJobQuestion"
  | "setJobEnvironment"
  | "setJobDependencies"
  | "dropJobDependency"
  | "fixJobConflicts"
  | "setJobArchived"
  | "archiveDoneJobs"
  | "setGoalArchived"
  | "writeGoalPlan"
  | "releaseJob"
  | "deleteJob"
  | "listRepositoryIssues"
  | "importRepositoryIssues"
  | "listRepositories"
  | "listConnections"
  | "addConnection"
  | "removeConnection"
  | "setConnection"
  | "refreshConnectionTools"
  | "startConnectionSignIn"
  | "finishConnectionSignIn"
  | "getRepositoryConnections"
  | "setRepositoryConnections"
  | "listJobCalls"
  | "listRepositorySecrets"
  | "getRepositoryChecklist"
  | "listApps"
  | "setRepositorySecret"
  | "removeRepositorySecret"
  | "getSettings"
  | "listModels"
  | "setModelDefault"
  | "getGitIdentity"
  | "setGitIdentity"
  | "clearGitIdentity"
  | "setJobAgent"
  | "setGoalAgent"
  | "setGoalPlanner"
  | "startGoalPhase"
  | "clearGoalPlanner"
  | "updateSettings"
  | "putRepository"
  | "removeRepository"
  | "listTokens"
  | "getLimits"
  | "listAgents"
  | "signInAgent"
  | "cancelAgentSignIn"
  | "signOutAgent"
  | "listAudit"
  | "listDecisions"
  | "getSource"
  | "getReleases"
  | "getStorage"
  | "getInfo"
  | "publishRelease"
  | "createDecision"
  | "archiveDecision"
  | "listPlaybooks"
  | "listGoals"
  | "getGoal"
  | "createGoal"
  | "listGoalMessages"
  | "sendGoalMessage"
  | "approveGoal"
  | "cancelGoal"
  | "setToken"
  | "removeToken"
  | "getSlack"
  | "setSlack"
  | "testSlack"
  | "getLead"
  | "setLead"
  | "allowLeadItem"
  | "replyToLeadItem"
  | "handOverGoal"
  | "listLeadDecisions";
export type Params = {
  id?: string;
  dependencyId?: string;
  proofId?: string;
  provider?: string;
  owner?: string;
  name?: string;
  secret?: string;
  version?: string;
  path?: string;
};

/** What every group of handlers is given: the stores, plus the two helpers the whole API shares. */
export type Context = Dependencies & {
  log(entry: AuditRecord): void;
  openIssues(repository: { provider: string; owner: string; name: string }): Promise<ScmIssuePage>;
};

/** One group of related actions. Returns undefined for an action that is not its own. */
export type Handler = (action: AdminAction, request: Request, params: Params) => Promise<Response | undefined>;
