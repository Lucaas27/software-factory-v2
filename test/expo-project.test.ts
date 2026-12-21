import { expect, test } from "vitest";
import { ExpoProjectError, expoProject } from "../src/releases/expo-project.ts";

type Call = { body: { query: string; variables: Record<string, unknown> }; auth: string | null };

function fake(answers: unknown[]) {
  const calls: Call[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      body: JSON.parse(String(init?.body)),
      auth: new Headers(init?.headers).get("authorization"),
    });
    const next = answers.shift();

    if (next instanceof Error) throw next;
    if (next instanceof Response) return next;

    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;

  return { calls, fetcher };
}

const robot = { data: { meActor: { __typename: "Robot", accounts: [{ id: "acc1", name: "acme" }] } } };
const notFound = {
  data: { app: { byFullName: null } },
  errors: [{ message: "Experience not found", extensions: { errorCode: "EXPERIENCE_NOT_FOUND" } }],
};
const projectId = "1234abcd-0000-4000-8000-000000000000";

test("it creates the project on the token's account when there is none, and returns the owner and ID", async () => {
  const { calls, fetcher } = fake([robot, notFound, { data: { app: { createApp: { id: projectId } } } }]);

  await expect(expoProject({ token: "t", fetcher }).ensure("streaks")).resolves.toEqual({
    owner: "acme",
    projectId,
  });
  expect(calls[0]?.auth).toBe("Bearer t");
  expect(calls[1]?.body.variables).toEqual({ fullName: "@acme/streaks" });
  expect(calls[2]?.body.query).toContain("createApp");
  expect(calls[2]?.body.variables).toEqual({ appInput: { accountId: "acc1", projectName: "streaks" } });
});

test("a project that already exists is used, so a retry makes no second one", async () => {
  const { calls, fetcher } = fake([robot, { data: { app: { byFullName: { id: projectId } } } }]);

  await expect(expoProject({ token: "t", fetcher }).ensure("streaks")).resolves.toEqual({
    owner: "acme",
    projectId,
  });
  expect(calls).toHaveLength(2);
});

test("a person's token uses their own account when it can see others too", async () => {
  const person = {
    data: {
      meActor: {
        __typename: "User",
        accounts: [
          { id: "org1", name: "team" },
          { id: "me1", name: "jo" },
        ],
        primaryAccount: { id: "me1", name: "jo" },
      },
    },
  };
  const { calls, fetcher } = fake([person, notFound, { data: { app: { createApp: { id: projectId } } } }]);

  await expect(expoProject({ token: "t", fetcher }).ensure("streaks")).resolves.toEqual({ owner: "jo", projectId });
  expect(calls[2]?.body.variables).toEqual({ appInput: { accountId: "me1", projectName: "streaks" } });
});

test("failures are plain sentences that never repeat the token or what Expo said", async () => {
  const cases: unknown[][] = [
    [new Error("socket t")],
    [new Response("no t", { status: 401 })],
    [{ data: { meActor: { __typename: "Robot", accounts: [] } } }],
    [robot, { data: null, errors: [{ message: "secret t", extensions: { errorCode: "UNAUTHORIZED" } }] }],
    [robot, notFound, { data: null, errors: [{ message: "Robot may not create t" }] }],
    [robot, notFound, { data: { app: { createApp: { id: "" } } } }],
  ];

  for (const answers of cases) {
    const { fetcher } = fake(answers);
    const error = await expoProject({ token: "t", fetcher })
      .ensure("streaks")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExpoProjectError);
    expect((error as Error).message).toMatch(/^[A-Z].*\.$/s);
    expect((error as Error).message).not.toMatch(/\bt\b|secret|socket|Robot may/);
  }
});
