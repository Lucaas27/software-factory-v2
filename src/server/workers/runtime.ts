import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { parseSecretKey } from "../../secrets/crypto.ts";
import { ClaimStore } from "../../storage/claims.ts";
import { FactoryProcessStore } from "../../storage/factory-processes.ts";
import { startClaimMaintenance } from "../claim-maintenance.ts";
import { createWorkerApi } from "./api.ts";

type WorkerApi = ReturnType<typeof createWorkerApi>;
type WorkerAction = Parameters<WorkerApi>[0];

declare global {
  var factoryWorkerApi: WorkerApi | undefined;
}

function workerApi(): WorkerApi {
  if (globalThis.factoryWorkerApi) {
    return globalThis.factoryWorkerApi;
  }

  const path = process.env.FACTORY_DATABASE_PATH;

  if (!path || !isAbsolute(path)) {
    throw new Error("FACTORY_DATABASE_PATH must be an absolute path");
  }

  const claims = new ClaimStore(path, {
    secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY),
    authorityDirectory: join(dirname(path), "proxy"),
  });

  const processes = new FactoryProcessStore(path);

  try {
    const api = createWorkerApi({
      claims,
      now: Date.now,
      workerSeen: (commit) => processes.workerSeen(commit, new Date().toISOString()),
    });
    startClaimMaintenance(path);
    globalThis.factoryWorkerApi = api;
    return api;
  } catch (error) {
    processes.close();
    claims.close();
    throw error;
  }
}

export async function workerRequest(action: WorkerAction, request: Request): Promise<Response> {
  try {
    return await workerApi()(action, request);
  } catch {
    const requestId = randomUUID();
    console.error("Worker API unavailable", { requestId });

    return Response.json(
      {
        error: {
          code: "unavailable",
          message: "Worker API unavailable",
          requestId,
          retryable: action === "claim" || action === "heartbeat",
        },
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
