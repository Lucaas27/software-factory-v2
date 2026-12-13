import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

type Service = { networks?: string[] };
const { services, networks } = parse(readFileSync("compose.yaml", "utf8"), { merge: true }) as {
  services: Record<string, Service>;
  networks?: Record<string, { internal?: boolean } | null>;
};
const joined = (name: string) => services[name]!.networks ?? ["default"];
const shares = (a: string, b: string) => joined(a).some((network) => joined(b).includes(network));

// The Docker API can hand out any container's files and environment, the factory's keys included.
test("agents cannot reach the Docker proxy or the log viewer", () => {
  for (const app of ["factory", "worker"]) {
    expect(shares(app, "docker-proxy"), `${app} and docker-proxy`).toBe(false);
    expect(shares(app, "logs"), `${app} and logs`).toBe(false);
  }
});

test("only the log viewer talks to the Docker proxy, on a network with no way out", () => {
  const onProxy = Object.keys(services).filter((name) => name !== "docker-proxy" && shares(name, "docker-proxy"));

  expect(onProxy).toEqual(["logs"]);
  expect(joined("docker-proxy").every((network) => networks?.[network]?.internal)).toBe(true);
});

test("the tunnel still reaches the dashboard and the log viewer, and the worker the dashboard", () => {
  expect(shares("tunnel", "factory")).toBe(true);
  expect(shares("tunnel", "logs")).toBe(true);
  expect(shares("worker", "factory")).toBe(true);
});

test("the image has a user and a closed folder for each job slot", () => {
  const image = readFileSync("Dockerfile", "utf8");
  const prepare = readFileSync("scripts/prepare-volumes.sh", "utf8");

  expect(image).toContain("FACTORY_AGENT_SLOTS_DIR=/agent/slots");
  expect(image).toContain("node ALL=(%agents) NOPASSWD: ALL");
  // Root's, so a job cannot open its slot to the others by changing the folder's permissions.
  expect(prepare).toContain('install -d -o root -g "agent$n" -m 750 "/agent/slots/agent$n"');
  expect(prepare).toContain('-m 750 "/agent/slots/agent$n/work"');
  expect(prepare).toContain('-m 2750 "/agent/shared/agent$n"');
  // What the agent user keeps, the sign-ins included, is closed to the slots.
  expect(prepare).toContain("chmod 750 /agent/work");
});

test("every slot can read the whole Flutter install it takes its copy from", () => {
  expect(readFileSync("Dockerfile", "utf8")).toContain("chmod -R a+rX /opt/flutter");
});
