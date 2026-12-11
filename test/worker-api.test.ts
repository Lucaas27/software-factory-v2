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

test("worker API enrolls once, binds claims to credentials and rejects revoked workers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-api-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims, workers });

  try {
    const job = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Work item",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude"] });
    const enrolled = await handle("enroll", request({ token: enrollment.token }));
    expect(enrolled.status).toBe(200);
    expect(enrolled.headers.get("cache-control")).toBe("no-store");
    const { credential } = (await enrolled.json()) as { credential: string };
    expect((await handle("enroll", request({ token: enrollment.token }))).status).toBe(401);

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
  const handle = createWorkerApi({ claims, workers });

  try {
    const unauthorized = await handle("claim", request({ requestId: randomUUID() }));
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json()).error).toMatchObject({
      code: "unauthorized",
      retryable: false,
    });

    const invalid = await handle("enroll", request({ token: "bad", extra: true }));
    expect(invalid.status).toBe(400);
    const oversized = await handle("enroll", request({ token: "a".repeat(9_000) }));
    expect(oversized.status).toBe(413);
    const wrongMedia = await handle(
      "enroll",
      new Request("https://factory.example", {
        method: "POST",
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
  const handle = createWorkerApi({ claims, workers });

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

test("enrollment attempts are bounded with a retry delay", async () => {
  const claims = new ClaimStore(":memory:");
  const workers = new WorkerCredentialStore(":memory:");
  let now = 1_800_000_000_000;
  const handle = createWorkerApi({ claims, workers, now: () => now });

  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await handle("enroll", request({ token: "bad" }))).status).toBe(401);
    }

    const limited = await handle("enroll", request({ token: "bad" }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("900");
    now += 900_000;
    expect((await handle("enroll", request({ token: "bad" }))).status).toBe(401);
  } finally {
    workers.close();
    claims.close();
  }
});
