import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { openDatabase } from "../src/storage/database.ts";
import { DesignStore, InvalidDesignError } from "../src/storage/designs.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { migrations } from "../src/storage/migrations/index.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const pack: Record<string, string> = {
  "index.html": '<a href="home.html">Home</a>',
  "home.html": "<p>Hi</p>",
  "brief.md": "#",
  "flow.md": "#",
  "style.md": "#",
  "tokens.json": "{}",
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-designs-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  repositories.close();
  const db = openDatabase(path);
  const goals = new GoalStore(db);
  const designs = new DesignStore(db);
  const goal = goals.create({
    repositoryId: repository.id,
    title: "Shop",
    provider: "claude",
    product: true,
    design: "existing",
  });
  let generation = 0;
  /** A plan row from the planner's latest run, as the worker API saves one. */
  const savePlan = () => {
    generation += 1;
    return Number(
      db
        .prepare("INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at) VALUES (?, ?, ?, '{}', 1)")
        .run(goal.id, goal.plannerJobId, generation).lastInsertRowid,
    );
  };
  const stagePack = (files = pack) => {
    for (const [file, text] of Object.entries(files)) {
      designs.stage(goal.id, goal.plannerJobId!, generation, file, encode(text), 1);
    }
  };
  const count = () =>
    (db.prepare("SELECT count(*) c FROM design_files WHERE goal_id = ?").get(goal.id) as { c: number }).c;

  return {
    db,
    goals,
    goal,
    designs,
    savePlan,
    stagePack,
    count,
    get generation() {
      return generation;
    },
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("each sealed pack is the goal's next version, and its plan points at it", () => {
  const f = setup();

  const first = f.savePlan();
  f.stagePack();
  expect(f.designs.latest(f.goal.id)).toBeNull();
  expect(f.designs.seal(f.goal.id, f.goal.plannerJobId!, f.generation, first)).toBe(1);

  const second = f.savePlan();
  f.stagePack({ ...pack, "home.html": "<p>Hello</p>" });
  expect(f.designs.seal(f.goal.id, f.goal.plannerJobId!, f.generation, second)).toBe(2);

  expect(f.designs.latest(f.goal.id)).toBe(2);
  expect(f.db.prepare("SELECT id, design_version FROM goal_plans ORDER BY id").all()).toEqual([
    { id: first, design_version: 1 },
    { id: second, design_version: 2 },
  ]);
  expect(new TextDecoder().decode(f.designs.file(f.goal.id, 1, "home.html")!)).toBe("<p>Hi</p>");
  expect(new TextDecoder().decode(f.designs.file(f.goal.id, 2, "home.html")!)).toBe("<p>Hello</p>");
  expect(f.designs.file(f.goal.id, 3, "home.html")).toBeNull();
  expect(f.designs.file(f.goal.id, 1, "away.html")).toBeNull();
  expect(f.designs.files(f.goal.id, 2).map((file) => file.path)).toEqual(Object.keys(pack).sort());
  f.close();
});

test("an incomplete pack is not sealed, and nothing of it stays", () => {
  const f = setup();
  const plan = f.savePlan();
  const { "flow.md": _, ...incomplete } = pack;
  f.stagePack(incomplete);

  expect(f.designs.seal(f.goal.id, f.goal.plannerJobId!, f.generation, plan)).toBeNull();
  expect(f.count()).toBe(0);
  expect(f.designs.latest(f.goal.id)).toBeNull();
  expect(f.db.prepare("SELECT design_version FROM goal_plans WHERE id = ?").get(plan)).toEqual({
    design_version: null,
  });
  f.close();
});

test("staging refuses a bad file, a 41st file and more than 4 MB in all", () => {
  const f = setup();
  const stage = (path: string, bytes: Uint8Array) =>
    f.designs.stage(f.goal.id, f.goal.plannerJobId!, 1, path, bytes, 1);

  expect(() => stage("../away.html", encode("<p>"))).toThrow(InvalidDesignError);
  expect(() => stage("home.html", encode("<SCRIPT>"))).toThrow(InvalidDesignError);
  for (let index = 0; index < 40; index += 1) {
    stage(`page-${index}.md`, encode("#"));
  }
  expect(() => stage("page-40.md", encode("#"))).toThrow(InvalidDesignError);
  // Sending a file again replaces it rather than adding one.
  stage("page-0.md", encode("# again"));
  expect(f.count()).toBe(40);

  const big = new Uint8Array(500 * 1024).fill(35);
  const other = (index: number) => f.designs.stage(f.goal.id, f.goal.plannerJobId!, 2, `big-${index}.md`, big, 1);
  for (let index = 0; index < 8; index += 1) {
    other(index);
  }
  expect(() => other(8)).toThrow(/4 MB/);
  f.close();
});

test("removing a goal's design leaves no row of it", () => {
  const f = setup();
  const plan = f.savePlan();
  f.stagePack();
  f.designs.seal(f.goal.id, f.goal.plannerJobId!, f.generation, plan);
  f.savePlan();
  f.stagePack();

  f.designs.remove(f.goal.id);
  expect(f.count()).toBe(0);
  expect(f.designs.latest(f.goal.id)).toBeNull();
  f.close();
});

test("cancelling a designed goal removes its design", () => {
  const f = setup();
  const plan = f.savePlan();
  f.stagePack();
  f.designs.seal(f.goal.id, f.goal.plannerJobId!, f.generation, plan);

  f.goals.cancel(f.goal.id);
  expect(f.count()).toBe(0);
  f.close();
});

test("an existing repository's product is checked as a design only when its newest plan has one", () => {
  const f = setup();
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(f.goal.plannerJobId);
  const plain = {
    summary: "s",
    brief: "b",
    phases: [
      { title: "One", description: "d" },
      { title: "Two", description: "d" },
    ],
  };
  const plan = f.savePlan();
  f.stagePack();
  f.designs.seal(f.goal.id, f.goal.plannerJobId!, f.generation, plan);
  const marked = { ...plain, phases: [{ ...plain.phases[0]!, sampleApp: true }, plain.phases[1]!] };
  // Goal 1 as the sample-data app, and the look it waits for, are for new products only.
  expect(() => f.goals.approvePhases(f.goal.id, marked)).toThrow(/sampleApp/);

  // A newer plan whose pack was refused has no design, even though version 1 is still stored.
  f.savePlan();
  expect(f.goals.approvePhases(f.goal.id, plain)).toHaveLength(2);
  f.close();
});

test("migration 065 run twice leaves the same schema", () => {
  const db = new DatabaseSync(":memory:");
  const schema = () =>
    db
      .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name")
      .all()
      .map((row) => ({ ...row }));

  for (const migration of migrations) {
    migration.up(db);
  }
  const once = schema();
  migrations.find((migration) => migration.version === 65)!.up(db);

  expect(schema()).toEqual(once);
  expect(once.find((row) => row.name === "design_files")).toBeDefined();
  db.close();
});
