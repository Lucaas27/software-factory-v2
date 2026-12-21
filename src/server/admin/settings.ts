import { z } from "zod";
import { modelDefaultInput } from "../../agents/model-names.ts";
import { SignInError } from "../../agents/sign-in.ts";
import { gitIdentityInput, settingsUpdateInput } from "../../storage/settings.ts";
import { isSharedSecret, sharedSecretLabel, type TokenName, tokenName, tokenValueFor } from "../../storage/tokens.ts";
import { RequestError, readJson } from "../http.ts";
import type { SecretsCopied } from "../product-approval.ts";
import { deliveryWords, jobProviders } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** Settings: agents and their sign-in, models, limits, tokens, storage and the settings themselves. */
export function settingsHandlers(context: Context): Handler {
  const { settings, tokens, agents, agentModels, limits, storageSize, info, copySharedSecrets, log } = context;

  const copyToApps = async (copy: NonNullable<typeof copySharedSecrets>, saved: TokenName) => {
    let result: SecretsCopied;

    try {
      result = await copy(saved);
    } catch {
      // Not even the error's words are kept: they could hold what was being sent.
      result = { copied: [], failed: [{ repository: "the app repositories", reason: "The copy could not be done." }] };
    }

    if (result.copied.length > 0) {
      log({ action: "app.secrets_copied", summary: `Copied the shared secrets into ${result.copied.join(", ")}` });
    }

    if (result.failed.length > 0) {
      log({
        action: "app.secrets_copy_failed",
        summary: `Could not copy the shared secrets into ${result.failed.map((one) => one.repository).join(", ")}`,
      });
    }

    if (result.signing?.started.length) {
      log({
        action: "app.signing_started",
        summary: `Started setting up iOS signing in ${result.signing.started.join(", ")}`,
      });
    }

    if (result.signing?.failed.length) {
      log({
        action: "app.signing_start_failed",
        summary: `Could not start setting up iOS signing in ${result.signing.failed.map((one) => one.repository).join(", ")}`,
      });
    }

    return result.failed;
  };

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (action === "listAgents") {
      const stored = new Map(tokens?.list().map((token) => [token.name, token.source]) ?? []);
      const tokenFor = { claude: "claude_oauth", codex: "codex_api_key", copilot: "copilot_token" } as const;
      const list = await Promise.all(
        jobProviders.options.map(async (provider) => {
          const status = provider === "claude" ? undefined : await agents?.status(provider);
          const method = stored.get(tokenFor[provider]) ? "token" : status?.signedIn ? "sign-in" : null;

          return {
            provider,
            canSignIn: Boolean(status),
            installed: status?.installed ?? true,
            ready: method !== null && (status?.installed ?? true),
            method,
            pending: status?.pending ?? null,
            error: status?.error ?? null,
          };
        }),
      );
      return Response.json({ agents: list }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "signInAgent" || action === "cancelAgentSignIn" || action === "signOutAgent") {
      if (!agents) {
        throw new RequestError(409, "agents_unavailable", "Agents are signed in on the machine that runs the jobs");
      }

      const provider = z.enum(["codex", "copilot"]).parse(params.id);

      if (action === "signInAgent") {
        try {
          return Response.json({ pending: await agents.start(provider) }, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          if (error instanceof SignInError) {
            throw new RequestError(409, "sign_in_failed", error.message);
          }

          throw error;
        }
      }

      await (action === "cancelAgentSignIn" ? agents.cancel(provider) : agents.signOut(provider));

      if (action === "signOutAgent") {
        log({ action: "agent.signed_out", summary: `Signed ${provider} out` });
      }

      return Response.json({}, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getLimits") {
      return Response.json({ limits: limits?.list() ?? [] }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "listModels") {
      return Response.json(
        { models: agentModels?.list() ?? {}, defaults: agentModels?.defaults() ?? {} },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (action === "setModelDefault") {
      if (!agentModels) {
        throw new RequestError(409, "models_unavailable", "Default models are not available on this server");
      }

      const input = modelDefaultInput.parse(await readJson(request, 1_024));
      agentModels.setDefault(input);
      log({
        action: "settings.models",
        summary: `Set the default for ${input.provider}: ${input.model ?? "agent's model"}, ${input.effort ?? "agent's"} effort`,
      });

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "getGitIdentity") {
      return Response.json({ identity: settings.gitIdentity() }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "setGitIdentity") {
      const identity = settings.setGitIdentity(gitIdentityInput.parse(await readJson(request, 1_024)));
      log({ action: "settings.git_identity", summary: `Set the commit author to ${identity?.name}` });

      return Response.json({ identity }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "clearGitIdentity") {
      settings.setGitIdentity(null);
      log({ action: "settings.git_identity", summary: "Cleared the commit author; the default applies" });

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "getSettings") {
      return Response.json({ settings: settings.get() }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "updateSettings") {
      const input = settingsUpdateInput.parse(await readJson(request, 8_192));
      const before = settings.get();
      const after = settings.update(input);
      const changes = [
        before.maxConcurrent !== after.maxConcurrent && `jobs at once ${before.maxConcurrent} → ${after.maxConcurrent}`,
        before.enabledProviders.join() !== after.enabledProviders.join() &&
          `agents ${after.enabledProviders.join(", ") || "none"}`,
        before.deliveryMode !== after.deliveryMode && `delivery ${deliveryWords[after.deliveryMode]}`,
        before.maxAttempts !== after.maxAttempts && `attempts ${before.maxAttempts} → ${after.maxAttempts}`,
      ].filter((change): change is string => Boolean(change));

      if (changes.length) {
        log({ action: "settings.changed", summary: `Changed settings: ${changes.join("; ")}` });
      }

      return Response.json(
        { settings: after },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    }

    if (action === "getStorage") {
      if (!storageSize) {
        throw new RequestError(409, "storage_unavailable", "Storage is not available on this server");
      }

      return Response.json(storageSize(), { headers: { "cache-control": "no-store" } });
    }

    if (action === "getInfo") {
      if (!info) {
        throw new RequestError(409, "info_unavailable", "This server cannot say which commit it runs");
      }

      return Response.json(info(), { headers: { "cache-control": "no-store" } });
    }

    if (action === "listTokens" || action === "setToken" || action === "removeToken") {
      if (!tokens) {
        throw new RequestError(409, "tokens_unavailable", "Tokens are set in this server's environment only");
      }

      if (action === "listTokens") {
        return Response.json({ tokens: tokens.list() }, { headers: { "cache-control": "no-store" } });
      }

      const name = tokenName.parse(params.name);

      if (action === "setToken" && name.startsWith("github_")) {
        throw new RequestError(400, "invalid_input", "Connect GitHub by signing in with it; a token cannot be pasted");
      }

      const token =
        action === "setToken"
          ? tokens.set(
              name,
              z
                .object({ value: tokenValueFor(name) })
                .strict()
                .parse(await readJson(request, 8_192)).value,
            )
          : tokens.remove(name);
      log({
        action: action === "setToken" ? "token.saved" : "token.removed",
        summary: `${action === "setToken" ? "Saved" : "Removed"} the ${isSharedSecret(name) ? sharedSecretLabel(name) : `${name.replace("_", " ")} token`}`,
      });

      // A shared secret saved here also reaches the apps that exist. The save stands whatever happens to the copy.
      const copyFailed =
        action === "setToken" && isSharedSecret(name) && copySharedSecrets
          ? await copyToApps(copySharedSecrets, name)
          : [];

      return Response.json(
        { token, ...(copyFailed.length > 0 ? { copyFailed } : {}) },
        { headers: { "cache-control": "no-store" } },
      );
    }

    return undefined;
  };
}
