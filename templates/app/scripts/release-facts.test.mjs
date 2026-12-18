import assert from "node:assert/strict";
import { test } from "node:test";
import { previousVersion, restoredBookmark, restorePoint, workerUrl } from "./release-facts.mjs";

const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const BOOKMARK = "00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683";

test("restorePoint reads the bookmark and falls back to the time it was asked", () => {
  const at = "2026-12-18T10:00:00Z";
  assert.deepEqual(restorePoint(JSON.stringify({ bookmark: BOOKMARK }), at), { bookmark: BOOKMARK, at });
  const timed = restorePoint(JSON.stringify({ bookmark: BOOKMARK, created_at: "2026-12-18T10:00:05.123Z" }), at);
  assert.equal(timed.at, "2026-12-18T10:00:05.123Z");
});

test("restorePoint refuses anything it does not recognise", () => {
  const at = "2026-12-18T10:00:00Z";
  for (const text of [
    "",
    "nope",
    "[]",
    "{}",
    JSON.stringify({ bookmark: "bad value!" }),
    JSON.stringify({ bookmark: 5 }),
  ]) {
    assert.throws(() => restorePoint(text, at), /restore point/, text);
  }
  assert.throws(() => restorePoint(JSON.stringify({ bookmark: BOOKMARK }), "yesterday"), /restore point/);
});

test("previousVersion takes the newest deployment's single full-traffic version", () => {
  const list = [
    { created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: V1, percentage: 100 }] },
    { created_on: "2026-12-02T00:00:00Z", versions: [{ version_id: V2, percentage: 100 }] },
  ];
  assert.equal(previousVersion(JSON.stringify(list)), V2);
  assert.equal(previousVersion(JSON.stringify([...list].reverse())), V2);
});

test("previousVersion says none for an empty list and refuses what it cannot read", () => {
  assert.equal(previousVersion("[]"), "");
  const split = [
    {
      created_on: "2026-12-02T00:00:00Z",
      versions: [
        { version_id: V1, percentage: 50 },
        { version_id: V2, percentage: 50 },
      ],
    },
  ];
  for (const text of [
    "",
    "x",
    "{}",
    JSON.stringify(split),
    JSON.stringify([{ versions: [] }]),
    JSON.stringify([{ created_on: "2026-12-02T00:00:00Z", versions: [{ version_id: "no", percentage: 100 }] }]),
  ]) {
    assert.throws(() => previousVersion(text), /Worker version/, text);
  }
});

test("workerUrl finds the address printed for the named Worker only", () => {
  const log =
    "Uploaded\nDeployed other-api to https://other-api.me.workers.dev\n  https://my-api-production.me.workers.dev\nCurrent Version ID: x";
  assert.equal(workerUrl(log, "my-api-production"), "https://my-api-production.me.workers.dev");
  assert.equal(workerUrl(log, "missing"), "");
  assert.equal(workerUrl("https://my-api-production.evil.com", "my-api-production"), "");
});

test("restoredBookmark accepts only a result naming the bookmark that was asked for", () => {
  assert.equal(
    restoredBookmark(JSON.stringify({ bookmark: BOOKMARK, previous_bookmark: "abc-1" }), BOOKMARK),
    BOOKMARK,
  );
  for (const text of [
    "",
    "nope",
    "[]",
    "{}",
    "null",
    JSON.stringify({ previous_bookmark: BOOKMARK }),
    JSON.stringify({ bookmark: "00000001-00000001-00000001-aaaa" }),
    JSON.stringify({ bookmark: 5 }),
  ]) {
    assert.throws(() => restoredBookmark(text, BOOKMARK), /Could not confirm the restore/, text);
  }
  assert.throws(() => restoredBookmark(JSON.stringify({ bookmark: "bad value!" }), "bad value!"), /Could not confirm/);
});
