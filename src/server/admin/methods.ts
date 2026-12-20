import type { AdminAction } from "./types.ts";

/** The HTTP method each action needs, and whether it only reads (reads skip the origin check). */
export function methodFor(action: AdminAction): {
  method: "GET" | "PUT" | "DELETE" | "PATCH" | "POST";
  reads: boolean;
} {
  const readAction =
    action === "listJobs" ||
    action === "getJob" ||
    action === "getJobHandoff" ||
    action === "getJobReview" ||
    action === "getJobEnvironment" ||
    action === "getJobNotes" ||
    action === "getUsage" ||
    action === "listJobProofs" ||
    action === "getJobProof" ||
    action === "getDesignPage" ||
    action === "getJobQuestion" ||
    action === "listRepositoryIssues" ||
    action === "listRepositories" ||
    action === "listRepositorySecrets" ||
    action === "getRepositoryChecklist" ||
    action === "listApps" ||
    action === "listConnections" ||
    action === "finishConnectionSignIn" ||
    action === "getRepositoryConnections" ||
    action === "listJobCalls" ||
    action === "getSettings" ||
    action === "listModels" ||
    action === "getGitIdentity" ||
    action === "listTokens" ||
    action === "getLimits" ||
    action === "listAgents" ||
    action === "listAudit" ||
    action === "listDecisions" ||
    action === "getSource" ||
    action === "getReleases" ||
    action === "getStorage" ||
    action === "getInfo" ||
    action === "listPlaybooks" ||
    action === "listGoals" ||
    action === "getGoal" ||
    action === "listGoalMessages" ||
    action === "getLead" ||
    action === "getSlack" ||
    action === "listLeadDecisions";
  const expectedMethod = readAction
    ? "GET"
    : action === "putRepository" ||
        action === "updateSettings" ||
        action === "setJobEnvironment" ||
        action === "setRepositorySecret" ||
        action === "setRepositoryConnections" ||
        action === "setConnection" ||
        action === "setJobDependencies" ||
        action === "answerJobQuestion" ||
        action === "setToken" ||
        action === "setModelDefault" ||
        action === "setGitIdentity" ||
        action === "setJobAgent" ||
        action === "setGoalAgent" ||
        action === "setGoalPlanner" ||
        action === "setLead" ||
        action === "setSlack"
      ? "PUT"
      : action === "removeToken" ||
          action === "clearGitIdentity" ||
          action === "dropJobDependency" ||
          action === "removeRepository" ||
          action === "removeRepositorySecret" ||
          action === "removeConnection" ||
          action === "deleteJob" ||
          action === "cancelAgentSignIn" ||
          action === "clearGoalPlanner"
        ? "DELETE"
        : action === "setJobState"
          ? "PATCH"
          : "POST";

  return { method: expectedMethod, reads: readAction };
}
