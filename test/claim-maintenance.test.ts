import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { startClaimMaintenance } from "../src/server/claim-maintenance.ts";
import { ClaimStore, LeaseLostError } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";

test("maintenance sweeps without polling and leaves live attempts alone", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const dir = mkdtempSync(join(process.cwd(), ".factory-maintenance-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const shortClaims = new ClaimStore(path, { leaseMs: 5_000 });
  const longClaims = new ClaimStore(path, { leaseMs: 60_000 });
  let maintenance: ReturnType<typeof startClaimMaintenance> | undefined;

  try {
    const input = {
      repositoryId: "repo",
      title: "job",
      description: "",
      provider: "claude" as const,
      workerId: null,
    };
    jobs.create(input);
    jobs.create(input);
    const request = { workerId: "worker", providers: ["claude" as const] };
    const expired = shortClaims.claimNext({ ...request, requestId: randomUUID() })!;
    const live = longClaims.claimNext({ ...request, requestId: randomUUID() })!;
    maintenance = startClaimMaintenance(path);
    expect(startClaimMaintenance(path)).toBe(maintenance);
    expect(() => startClaimMaintenance(`${path}.other`)).toThrow(/different database/);

    vi.advanceTimersByTime(29_999);
    expect(jobs.get(expired.job.id)?.state).toBe("claimed");
    vi.advanceTimersByTime(1);
    expect(jobs.get(expired.job.id)?.state).toBe("interrupted");
    expect(jobs.get(live.job.id)?.state).toBe("claimed");
    expect(jobs.events(expired.job.id).map((event) => event.type)).toEqual([
      "created",
      "state_changed",
      "state_changed",
    ]);
    expect(() =>
      shortClaims.heartbeat({
        attemptId: expired.attemptId,
        generation: expired.generation,
        workerId: expired.workerId,
      }),
    ).toThrow(LeaseLostError);
    expect(
      longClaims.heartbeat({
        attemptId: live.attemptId,
        generation: live.generation,
        workerId: live.workerId,
      }),
    ).toBeGreaterThan(Date.now());
  } finally {
    maintenance?.stop();
    longClaims.close();
    shortClaims.close();
    jobs.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maintenance logs sanitized failures and continues on the next interval", () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(process.cwd(), ".factory-maintenance-error-"));
  const path = join(dir, "factory.sqlite");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const sweep = vi
    .spyOn(ClaimStore.prototype, "recoverExpired")
    .mockImplementationOnce(() => {
      throw new Error("sensitive secret");
    })
    .mockReturnValue(0);
  let maintenance: ReturnType<typeof startClaimMaintenance> | undefined;

  try {
    maintenance = startClaimMaintenance(path);
    expect(log).toHaveBeenCalledWith("Expired claim maintenance failed");
    vi.advanceTimersByTime(30_000);
    expect(sweep).toHaveBeenCalledTimes(2);
    maintenance.stop();
    vi.advanceTimersByTime(30_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  } finally {
    maintenance?.stop();
    sweep.mockRestore();
    log.mockRestore();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
