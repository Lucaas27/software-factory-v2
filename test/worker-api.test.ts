import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

function request(body: unknown, credential?: string): Request {
  return new Request("https://factory.example/api/v1/workers/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("worker API binds claims to credentials and rejects revoked workers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-api-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims });

  try {
    const job = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Work item",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);

    const id = randomUUID();
    const claimed = await handle("claim", request({ requestId: id }, credential));
    const { lease, serverNow } = await claimed.json();
    expect(lease.job.id).toBe(job.id);
    expect(serverNow).toBeLessThan(lease.expiresAt);
    const replay = await handle("claim", request({ requestId: id }, credential));
    expect((await replay.json()).lease.attemptId).toBe(lease.attemptId);
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    expect((await handle("report", request({ ...reference, state: "working" }, credential))).status).toBe(200);
    const heartbeat = await handle("heartbeat", request(reference, credential));
    expect(heartbeat.status).toBe(200);
    const timing = await heartbeat.json();
    expect(timing.serverNow).toBeLessThan(timing.expiresAt);

    workers.revoke(enrollment.worker.id);
    const revoked = await handle("report", request({ ...reference, state: "failed" }, credential));
    expect(revoked.status).toBe(401);
    expect(jobs.get(job.id)?.state).toBe("working");
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker API rejects malformed and oversized requests without exposing errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-api-invalid-"));
  const path = join(dir, "factory.sqlite");
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims });

  try {
    const unauthorized = await handle("claim", request({ requestId: randomUUID() }));
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json()).error).toMatchObject({
      code: "unauthorized",
      retryable: false,
    });

    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const invalid = await handle("claim", request({ requestId: randomUUID(), extra: true }, credential));
    expect(invalid.status).toBe(400);
    const oversized = await handle("claim", request({ requestId: "a".repeat(9_000) }, credential));
    expect(oversized.status).toBe(413);
    const wrongMedia = await handle(
      "claim",
      new Request("https://factory.example", {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        body: "text",
      }),
    );
    expect(wrongMedia.status).toBe(415);
  } finally {
    workers.close();
    claims.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claims are limited to configured providers within the enrolled capabilities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-capabilities-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims });

  try {
    const codex = jobs.create({
      repositoryId: "repo",
      title: "Codex job",
      description: "",
      provider: "codex",
      workerId: null,
    }).job;
    const claude = jobs.create({
      repositoryId: "repo",
      title: "Claude job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude", "codex"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);

    expect(
      (
        await handle(
          "claim",
          request(
            {
              requestId: randomUUID(),
              providers: ["claude", "copilot"],
            },
            credential,
          ),
        )
      ).status,
    ).toBe(403);
    expect((await handle("claim", request({ requestId: randomUUID(), providers: [] }, credential))).status).toBe(400);

    const requestId = randomUUID();
    const response = await handle(
      "claim",
      request(
        {
          requestId,
          providers: ["claude"],
        },
        credential,
      ),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).lease.job.id).toBe(claude.id);
    expect(jobs.get(codex.id)?.state).toBe("queued");
    expect(
      (
        await handle(
          "claim",
          request(
            {
              requestId,
              providers: ["codex"],
            },
            credential,
          ),
        )
      ).status,
    ).toBe(409);
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
