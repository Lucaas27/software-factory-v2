import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { lastProductionMarker, parseProductionMarker } from "../src/releases/production-marker.ts";

const script = join(process.cwd(), "templates", "app", "scripts", "production-marker.mjs");
const BOT = "github-actions[bot]";

/** The marker line exactly as the template's own script prints it. */
const templateMarker = (result: object) =>
  execFileSync("node", [script, JSON.stringify(result)], { encoding: "utf8" }).trim();
const marker = (result: object, id?: number) => ({ id, author: BOT, bot: true, body: templateMarker(result) });

test("every shape the template prints is read back unchanged", () => {
  const cases = [
    { step: "setup", ok: true },
    {
      step: "release",
      ok: true,
      version: "1.2.3",
      kind: "update",
      rolledBack: false,
      deployed: true,
      fingerprint: "abc",
    },
    {
      step: "release",
      ok: false,
      version: "1.2.4",
      kind: "build",
      rolledBack: true,
      deployed: false,
      reason: "health failed",
    },
    { step: "release", ok: false, version: "1.2.5", kind: "none", deployed: true, reason: "phone failed" },
    {
      step: "release",
      ok: false,
      version: "1.2.6",
      kind: "none",
      bookmark: "0000-abc-123",
      bookmarkAt: "2026-12-18T10:00:00.000Z",
    },
    { step: "store", ok: true, state: "submitted", version: "1.0.0", appId: "6471234567" },
    { step: "store", ok: true, state: "waiting_for_build" },
    { step: "store", ok: false, version: "1.0.1", reason: "Apple refused the key" },
    { step: "restore", ok: true, bookmark: "0000-abc-123", bookmarkAt: "2026-12-18T10:00:00.000Z" },
  ];

  for (const result of cases) {
    expect(parseProductionMarker(templateMarker(result))).toEqual(result);
  }
});

test("characters that could end the comment are escaped by the template and still read back", () => {
  const reason = 'bad --> <script> line\u2028break\u2029 "quoted" \\ \n second';
  const line = templateMarker({ step: "release", ok: false, reason });

  expect(line.split("\n")).toHaveLength(1);
  expect(line.slice("<!-- factory-production ".length, -" -->".length)).not.toMatch(/[<>\u2028\u2029]/);
  expect(parseProductionMarker(line)).toEqual({ step: "release", ok: false, reason });
});

test("a reason over 300 characters is cut, a fingerprint over 128 is refused", () => {
  expect(parseProductionMarker(templateMarker({ step: "release", ok: false, reason: "a".repeat(500) }))?.reason).toBe(
    "a".repeat(300),
  );
  expect(
    parseProductionMarker(
      `<!-- factory-production ${JSON.stringify({ step: "setup", ok: true, fingerprint: "f".repeat(129) })} -->`,
    ),
  ).toBeNull();
  expect(
    parseProductionMarker(
      `<!-- factory-production ${JSON.stringify({ step: "setup", ok: true, fingerprint: "f".repeat(128) })} -->`,
    ),
  ).not.toBeNull();
});

test("unknown fields are dropped and bad values make the marker unreadable", () => {
  const wrap = (value: object) => `<!-- factory-production ${JSON.stringify(value)} -->`;

  expect(parseProductionMarker(wrap({ step: "setup", ok: true, secret: "x" }))).toEqual({ step: "setup", ok: true });
  expect(parseProductionMarker(wrap({ step: "deploy", ok: true }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "setup", ok: 1 }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "release", ok: true, kind: "x" }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "release", ok: true, version: "v1" }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "release", ok: true, deployed: "yes" }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "release", ok: true, rolledBack: "no" }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "restore", ok: true, bookmark: "bad bookmark!" }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "restore", ok: true, bookmark: "a".repeat(129) }))).toBeNull();
  expect(parseProductionMarker(wrap({ step: "restore", ok: true, bookmarkAt: "yesterday" }))).toBeNull();
  expect(parseProductionMarker("<!-- factory-production {nope} -->")).toBeNull();
  expect(parseProductionMarker("nothing here")).toBeNull();
});

test("the last marker in a text wins, so a quoted older one cannot override it", () => {
  const text = `${templateMarker({ step: "release", ok: true })}\nquote\n${templateMarker({ step: "release", ok: false, reason: "new" })}`;

  expect(parseProductionMarker(text)).toEqual({ step: "release", ok: false, reason: "new" });
  // A last marker that cannot be read is not replaced by an earlier good one.
  expect(
    parseProductionMarker(`${templateMarker({ step: "setup", ok: true })}\n<!-- factory-production {nope} -->`),
  ).toBeNull();
});

test("only the Actions bot is believed, newest first wins, and the step filters", () => {
  const forged = { id: 9, author: "mallory", bot: false, body: templateMarker({ step: "release", ok: true }) };
  const spoof = { id: 8, author: BOT, bot: false, body: templateMarker({ step: "release", ok: true }) };
  const wrongAuthor = {
    id: 7,
    author: "someone-else[bot]",
    bot: true,
    body: templateMarker({ step: "release", ok: true }),
  };

  expect(lastProductionMarker([forged, spoof, wrongAuthor], "release")).toBeNull();
  expect(
    lastProductionMarker(
      [
        marker({ step: "release", ok: false, reason: "new" }, 3),
        marker({ step: "release", ok: false, reason: "old" }, 1),
        marker({ step: "restore", ok: true }, 4),
        forged,
        { id: 5, author: BOT, bot: true, body: "no marker" },
      ],
      "release",
    ),
  ).toEqual({ step: "release", ok: false, reason: "new" });
  expect(lastProductionMarker([marker({ step: "release", ok: true }, 1)], "restore")).toBeNull();
  expect(lastProductionMarker([marker({ step: "setup", ok: true }, 1)], "setup")).toEqual({ step: "setup", ok: true });
});

test("the production addresses and database id are read back, and bad ones are dropped without hiding the result", () => {
  const good = {
    step: "setup",
    ok: true,
    apiUrl: "https://api.streaks.workers.dev",
    webUrl: "https://streaks.pages.dev",
    databaseId: "0123abcd-0123-4abc-8def-0123456789ab",
  };

  expect(parseProductionMarker(templateMarker(good))).toEqual(good);

  const wrap = (value: object) => `<!-- factory-production ${JSON.stringify(value)} -->`;
  const bad = {
    step: "release",
    ok: true,
    apiUrl: "http://api.example.com",
    webUrl: "https://example.com/path",
    databaseId: "not-an-id",
  };

  expect(parseProductionMarker(wrap(bad))).toEqual({ step: "release", ok: true });
  expect(parseProductionMarker(templateMarker(bad))).toEqual({ step: "release", ok: true });
  expect(parseProductionMarker(wrap({ step: "release", ok: true, apiUrl: 5 }))).toEqual({ step: "release", ok: true });
  // The same pattern on both sides.
  expect(parseProductionMarker(wrap({ step: "release", ok: true, apiUrl: `https://${"a".repeat(201)}` }))).toEqual({
    step: "release",
    ok: true,
  });
});

test("a store marker with an unknown state or a bad app id is read without them", () => {
  const wrap = (value: object) => `<!-- factory-production ${JSON.stringify(value)} -->`;

  expect(parseProductionMarker(wrap({ step: "store", ok: true, state: "exploded", appId: "12ab" }))).toEqual({
    step: "store",
    ok: true,
  });
});

test("the newest store marker among a commit's comments is found by its step", () => {
  const comments = [
    marker({ step: "store", ok: true, state: "waiting_for_build" }, 1),
    marker({ step: "release", ok: true }, 2),
    marker({ step: "store", ok: true, state: "approved" }, 3),
  ];

  expect(lastProductionMarker(comments, "store")?.state).toBe("approved");
});
