import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import {
  appStoreToken,
  attachBuild,
  ensureFreePrice,
  ensureVersion,
  findApp,
  listingWithContact,
  makeApi,
  neverSent,
  newestBuild,
  reviewState,
  submitForReview,
} from "./store-submit.mjs";

// A fake api: answers by "METHOD /path" (query left off) and records every call.
function fakeApi(routes) {
  const calls = [];
  const api = async (path, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, path, body: init.body });
    const key = `${method} ${path.split("?")[0]}`;
    const answer = routes[key];
    if (answer === undefined) throw new Error(`no fake answer for ${key}`);
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(init.body, path) : answer;
  };
  api.calls = calls;
  return api;
}

test("the token is an ES256 JWT that verifies and lasts 15 minutes", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const now = new Date("2026-12-19T10:00:00Z");
  const jwt = appStoreToken({ keyId: "KEY123", issuerId: "issuer-1", privateKeyPem: pem, now });
  const [head, body, signature] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "ES256", kid: "KEY123", typ: "JWT" });
  const iat = Math.floor(now.getTime() / 1000);
  assert.deepEqual(JSON.parse(Buffer.from(body, "base64url")), {
    iss: "issuer-1",
    iat,
    exp: iat + 900,
    aud: "appstoreconnect-v1",
  });
  const ok = verify(
    "sha256",
    Buffer.from(`${head}.${body}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  assert.equal(ok, true);
});

test("a 401 answer throws without the token in the message", async () => {
  const token = "SECRET.TOKEN.VALUE";
  const fetchFn = async () =>
    new Response(JSON.stringify({ errors: [{ title: `Not authorized ${token}`, detail: "bad" }] }), { status: 401 });
  const api = makeApi(fetchFn, token);
  await assert.rejects(
    () => api("/v1/apps?filter[bundleId]=com.example.app"),
    (error) => {
      assert.match(error.message, /401/);
      assert.equal(error.message.includes(token), false);
      assert.equal(error.status, 401);
      return true;
    },
  );
});

test("api sends the token, gives the call a timeout and reads an empty answer as null", async () => {
  let seen;
  const fetchFn = async (url, init) => {
    seen = { url, init };
    return new Response(null, { status: 204 });
  };
  const api = makeApi(fetchFn, "tok");
  const result = await api("/v1/x", { method: "PATCH", body: { a: 1 } });
  assert.equal(result, null);
  assert.equal(seen.url, "https://api.appstoreconnect.apple.com/v1/x");
  assert.equal(seen.init.headers.authorization, "Bearer tok");
  assert.equal(seen.init.body, '{"a":1}');
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test("a network failure is reported in fixed words", async () => {
  const api = makeApi(async () => {
    throw new Error("connect ECONNRESET tok-secret");
  }, "tok-secret");
  await assert.rejects(
    () => api("/v1/x"),
    (error) => !error.message.includes("tok-secret") && /did not answer/.test(error.message),
  );
});

test("findApp returns the app id and says plainly when there is none", async () => {
  const api = fakeApi({ "GET /v1/apps": { data: [{ id: "123456", type: "apps" }] } });
  assert.deepEqual(await findApp(api, "com.example.app"), { id: "123456" });
  assert.match(api.calls[0].path, /filter\[bundleId\]=com\.example\.app/);
  const none = fakeApi({ "GET /v1/apps": { data: [] } });
  await assert.rejects(() => findApp(none, "com.example.app"), /not found in App Store Connect/);
  const odd = fakeApi({ "GET /v1/apps": { data: [{ id: 5 }] } });
  await assert.rejects(() => findApp(odd, "com.example.app"), /unexpected/);
});

const BUILDS = {
  data: [
    {
      id: "b3",
      attributes: { version: "3", uploadedDate: "2026-12-19T09:00:00Z", expired: false },
      relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "p2" } } },
    },
    {
      id: "b2",
      attributes: { version: "2", uploadedDate: "2026-12-18T09:00:00Z", expired: false },
      relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "p1" } } },
    },
  ],
  included: [
    { type: "preReleaseVersions", id: "p2", attributes: { version: "1.1.0" } },
    { type: "preReleaseVersions", id: "p1", attributes: { version: "1.0.0" } },
  ],
};

test("newestBuild returns the first processed build with its app version", async () => {
  const api = fakeApi({ "GET /v1/builds": BUILDS });
  assert.deepEqual(await newestBuild(api, "123", ""), { id: "b3", version: "1.1.0" });
  const path = api.calls[0].path;
  assert.match(path, /filter\[app\]=123/);
  assert.match(path, /filter\[processingState\]=VALID/);
  assert.match(path, /sort=-uploadedDate/);
  assert.match(path, /include=preReleaseVersion/);
});

test("newestBuild with after skips older builds and returns null when none is left", async () => {
  const api = fakeApi({ "GET /v1/builds": BUILDS });
  assert.equal((await newestBuild(api, "123", "2026-12-18T12:00:00Z")).id, "b3");
  assert.equal(await newestBuild(api, "123", "2026-12-19T09:00:00Z"), null);
  assert.equal(await newestBuild(fakeApi({ "GET /v1/builds": { data: [] } }), "123", ""), null);
});

test("newestBuild skips an expired build and refuses one without a version", async () => {
  const expired = {
    data: [{ ...BUILDS.data[0], attributes: { ...BUILDS.data[0].attributes, expired: true } }, BUILDS.data[1]],
    included: BUILDS.included,
  };
  assert.equal((await newestBuild(fakeApi({ "GET /v1/builds": expired }), "1", "")).id, "b2");
  const broken = { data: [BUILDS.data[0]], included: [] };
  await assert.rejects(() => newestBuild(fakeApi({ "GET /v1/builds": broken }), "1", ""), /version/);
});

test("ensureVersion reuses an editable version", async () => {
  const api = fakeApi({
    "GET /v1/apps/123/appStoreVersions": {
      data: [{ id: "v1", attributes: { versionString: "1.0.0", appVersionState: "PREPARE_FOR_SUBMISSION" } }],
    },
  });
  assert.deepEqual(await ensureVersion(api, "123", "1.0.0"), { id: "v1", state: "PREPARE_FOR_SUBMISSION" });
  assert.equal(api.calls.length, 1);
});

test("ensureVersion creates a missing version for iOS", async () => {
  const api = fakeApi({
    "GET /v1/apps/123/appStoreVersions": { data: [] },
    "POST /v1/appStoreVersions": { data: { id: "v9", attributes: { appVersionState: "PREPARE_FOR_SUBMISSION" } } },
  });
  assert.deepEqual(await ensureVersion(api, "123", "1.2.0"), { id: "v9", state: "PREPARE_FOR_SUBMISSION" });
  const post = api.calls[1].body.data;
  assert.equal(post.type, "appStoreVersions");
  assert.equal(post.attributes.versionString, "1.2.0");
  assert.equal(post.attributes.platform, "IOS");
  assert.deepEqual(post.relationships.app.data, { type: "apps", id: "123" });
});

test("ensureVersion refuses a version that is no longer editable", async () => {
  const api = fakeApi({
    "GET /v1/apps/123/appStoreVersions": {
      data: [{ id: "v1", attributes: { versionString: "1.0.0", appStoreState: "READY_FOR_SALE" } }],
    },
  });
  await assert.rejects(() => ensureVersion(api, "123", "1.0.0"), /cannot be changed/);
});

test("attachBuild sets the build on the version", async () => {
  const api = fakeApi({ "PATCH /v1/appStoreVersions/v1/relationships/build": null });
  await attachBuild(api, "v1", "b3");
  assert.deepEqual(api.calls[0].body, { data: { type: "builds", id: "b3" } });
});

test("ensureFreePrice does nothing when a schedule exists", async () => {
  const api = fakeApi({ "GET /v1/apps/123/appPriceSchedule": { data: { id: "s1", type: "appPriceSchedules" } } });
  assert.equal(await ensureFreePrice(api, "123"), false);
  assert.equal(api.calls.length, 1);
});

test("ensureFreePrice sets the free point in the USA when the app has no schedule", async () => {
  const missing = Object.assign(new Error("none"), { status: 404 });
  const api = fakeApi({
    "GET /v1/apps/123/appPriceSchedule": missing,
    "GET /v1/apps/123/appPricePoints": {
      data: [
        { id: "pp-paid", attributes: { customerPrice: "0.99" } },
        { id: "pp-free", attributes: { customerPrice: "0.0" } },
      ],
    },
    "POST /v1/appPriceSchedules": { data: { id: "s2" } },
  });
  assert.equal(await ensureFreePrice(api, "123"), true);
  assert.match(api.calls[1].path, /filter\[territory\]=USA/);
  const body = api.calls[2].body;
  assert.deepEqual(body.data.relationships.baseTerritory.data, { type: "territories", id: "USA" });
  const [ref] = body.data.relationships.manualPrices.data;
  assert.equal(ref.type, "appPrices");
  const [price] = body.included;
  assert.equal(price.id, ref.id);
  assert.deepEqual(price.relationships.appPricePoint.data, { type: "appPricePoints", id: "pp-free" });
});

test("ensureFreePrice never picks a paid point", async () => {
  const missing = Object.assign(new Error("none"), { status: 404 });
  const api = fakeApi({
    "GET /v1/apps/123/appPriceSchedule": missing,
    "GET /v1/apps/123/appPricePoints": { data: [{ id: "pp-paid", attributes: { customerPrice: "0.99" } }] },
  });
  await assert.rejects(() => ensureFreePrice(api, "123"), /free price/);
});

test("ensureFreePrice passes on an error that is not a missing schedule", async () => {
  const api = fakeApi({ "GET /v1/apps/123/appPriceSchedule": Object.assign(new Error("boom"), { status: 500 }) });
  await assert.rejects(() => ensureFreePrice(api, "123"), /boom/);
});

test("submitForReview creates the submission, adds the version, then submits", async () => {
  const api = fakeApi({
    "GET /v1/apps/123/reviewSubmissions": { data: [] },
    "POST /v1/reviewSubmissions": { data: { id: "rs1" } },
    "POST /v1/reviewSubmissionItems": { data: { id: "i1" } },
    "PATCH /v1/reviewSubmissions/rs1": { data: { id: "rs1" } },
  });
  await submitForReview(api, "123", "v1");
  assert.deepEqual(
    api.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`),
    [
      "GET /v1/apps/123/reviewSubmissions",
      "POST /v1/reviewSubmissions",
      "POST /v1/reviewSubmissionItems",
      "PATCH /v1/reviewSubmissions/rs1",
    ],
  );
  assert.match(api.calls[0].path, /filter\[state\]=READY_FOR_REVIEW/);
  assert.match(api.calls[0].path, /filter\[platform\]=IOS/);
  assert.deepEqual(api.calls[1].body.data.attributes, { platform: "IOS" });
  assert.deepEqual(api.calls[2].body.data.relationships.appStoreVersion.data, { type: "appStoreVersions", id: "v1" });
  assert.deepEqual(api.calls[3].body.data.attributes, { submitted: true });
});

test("submitForReview reuses a waiting submission and adds the item only when it is missing", async () => {
  const item = { relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: "v1" } } } };
  const withItem = fakeApi({
    "GET /v1/apps/123/reviewSubmissions": { data: [{ id: "rs7" }] },
    "GET /v1/reviewSubmissions/rs7/items": { data: [item] },
    "PATCH /v1/reviewSubmissions/rs7": { data: { id: "rs7" } },
  });
  await submitForReview(withItem, "123", "v1");
  assert.deepEqual(
    withItem.calls.map((c) => c.method),
    ["GET", "GET", "PATCH"],
  );
  const without = fakeApi({
    "GET /v1/apps/123/reviewSubmissions": { data: [{ id: "rs7" }] },
    "GET /v1/reviewSubmissions/rs7/items": { data: [] },
    "POST /v1/reviewSubmissionItems": { data: { id: "i2" } },
    "PATCH /v1/reviewSubmissions/rs7": { data: { id: "rs7" } },
  });
  await submitForReview(without, "123", "v1");
  assert.deepEqual(
    without.calls.map((c) => c.method),
    ["GET", "GET", "POST", "PATCH"],
  );
  assert.equal(
    without.calls.some((c) => c.path === "/v1/reviewSubmissions" && c.method === "POST"),
    false,
  );
});

test("submitForReview removes a stale item left by another version before adding the right one", async () => {
  const stale = { id: "i9", relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: "v0" } } } };
  const api = fakeApi({
    "GET /v1/apps/123/reviewSubmissions": { data: [{ id: "rs7" }] },
    "GET /v1/reviewSubmissions/rs7/items": { data: [stale] },
    "DELETE /v1/reviewSubmissionItems/i9": null,
    "POST /v1/reviewSubmissionItems": { data: { id: "i2" } },
    "PATCH /v1/reviewSubmissions/rs7": { data: { id: "rs7" } },
  });
  await submitForReview(api, "123", "v1");
  assert.deepEqual(
    api.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`),
    [
      "GET /v1/apps/123/reviewSubmissions",
      "GET /v1/reviewSubmissions/rs7/items",
      "DELETE /v1/reviewSubmissionItems/i9",
      "POST /v1/reviewSubmissionItems",
      "PATCH /v1/reviewSubmissions/rs7",
    ],
  );
});

test("submitForReview keeps the right item, deletes the stale one and adds nothing", async () => {
  const item = (id, version) => ({ id, relationships: { appStoreVersion: { data: { id: version } } } });
  const api = fakeApi({
    "GET /v1/apps/123/reviewSubmissions": { data: [{ id: "rs7" }] },
    "GET /v1/reviewSubmissions/rs7/items": { data: [item("i1", "v1"), item("i9", "v0")] },
    "DELETE /v1/reviewSubmissionItems/i9": null,
    "PATCH /v1/reviewSubmissions/rs7": { data: { id: "rs7" } },
  });
  await submitForReview(api, "123", "v1");
  assert.deepEqual(
    api.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`),
    [
      "GET /v1/apps/123/reviewSubmissions",
      "GET /v1/reviewSubmissions/rs7/items",
      "DELETE /v1/reviewSubmissionItems/i9",
      "PATCH /v1/reviewSubmissions/rs7",
    ],
  );
});

test("submitForReview reports a failed submit PATCH only when Apple gave no answer or a 5xx", async () => {
  const run = async (failure) => {
    const seen = [];
    const api = fakeApi({
      "GET /v1/apps/123/reviewSubmissions": { data: [] },
      "POST /v1/reviewSubmissions": { data: { id: "rs1" } },
      "POST /v1/reviewSubmissionItems": { data: { id: "i1" } },
      "PATCH /v1/reviewSubmissions/rs1": () => {
        if (failure) throw failure;
        return { data: { id: "rs1" } };
      },
    });
    const outcome = await submitForReview(api, "123", "v1", () => seen.push("no answer")).then(
      () => "ok",
      (error) => error.message,
    );
    return { seen, outcome };
  };
  assert.deepEqual(await run(new Error("did not answer")), { seen: ["no answer"], outcome: "did not answer" });
  assert.deepEqual(await run(Object.assign(new Error("down"), { status: 503 })), {
    seen: ["no answer"],
    outcome: "down",
  });
  assert.deepEqual(await run(Object.assign(new Error("refused"), { status: 409 })), { seen: [], outcome: "refused" });
  assert.deepEqual(await run(null), { seen: [], outcome: "ok" });
  const early = fakeApi({ "GET /v1/apps/123/reviewSubmissions": new Error("boom") });
  const seen = [];
  await assert.rejects(() => submitForReview(early, "123", "v1", () => seen.push("x")), /boom/);
  assert.deepEqual(seen, []);
});

test("submitForReview leaves items that are not for an App Store version alone", async () => {
  const api = fakeApi({
    "GET /v1/apps/123/reviewSubmissions": { data: [{ id: "rs7" }] },
    "GET /v1/reviewSubmissions/rs7/items": {
      data: [
        { id: "i1", relationships: { appStoreVersion: { data: { id: "v1" } } } },
        { id: "i5", relationships: { appEvent: { data: { id: "e1" } } } },
        { id: "i6", relationships: { appStoreVersion: { data: null } } },
      ],
    },
    "PATCH /v1/reviewSubmissions/rs7": { data: { id: "rs7" } },
  });
  await submitForReview(api, "123", "v1");
  assert.equal(
    api.calls.some((c) => c.method === "DELETE"),
    false,
  );
});

test("neverSent is true only for an editable version with no submission waiting or in review", async () => {
  const ask = (state, submissions) =>
    neverSent(
      fakeApi({
        "GET /v1/apps/123/appStoreVersions": {
          data: [{ id: "v1", attributes: { versionString: "1.0.0", appVersionState: state } }],
        },
        "GET /v1/apps/123/reviewSubmissions": { data: submissions },
      }),
      "123",
      "1.0.0",
    );
  assert.equal(await ask("PREPARE_FOR_SUBMISSION", []), true);
  assert.equal(await ask("READY_FOR_REVIEW", []), true);
  assert.equal(await ask("PREPARE_FOR_SUBMISSION", [{ id: "rs1" }]), false);
  assert.equal(await ask("WAITING_FOR_REVIEW", []), false);
  assert.equal(await ask("SOMETHING_NEW", []), false);
  const api = fakeApi({
    "GET /v1/apps/123/appStoreVersions": {
      data: [{ id: "v1", attributes: { versionString: "1.0.0", appVersionState: "PREPARE_FOR_SUBMISSION" } }],
    },
    "GET /v1/apps/123/reviewSubmissions": { data: [] },
  });
  await neverSent(api, "123", "1.0.0");
  assert.match(api.calls[1].path, /filter\[state\]=WAITING_FOR_REVIEW,IN_REVIEW/);
});

test("ensureVersion reuses a version a half-finished run left ready for review", async () => {
  const api = fakeApi({
    "GET /v1/apps/123/appStoreVersions": {
      data: [{ id: "v1", attributes: { versionString: "1.0.0", appVersionState: "READY_FOR_REVIEW" } }],
    },
  });
  assert.deepEqual(await ensureVersion(api, "123", "1.0.0"), { id: "v1", state: "READY_FOR_REVIEW" });
});

test("reviewState maps every Apple state, in both name sets", () => {
  const cases = {
    WAITING_FOR_REVIEW: "in_review",
    IN_REVIEW: "in_review",
    READY_FOR_REVIEW: "in_review",
    PENDING_DEVELOPER_RELEASE: "approved",
    PENDING_APPLE_RELEASE: "approved",
    PROCESSING_FOR_APP_STORE: "approved",
    PROCESSING_FOR_DISTRIBUTION: "approved",
    READY_FOR_SALE: "approved",
    READY_FOR_DISTRIBUTION: "approved",
    ACCEPTED: "approved",
    REJECTED: "rejected",
    METADATA_REJECTED: "rejected",
    INVALID_BINARY: "rejected",
    DEVELOPER_REJECTED: "cancelled",
    REPLACED_WITH_NEW_VERSION: "cancelled",
    SOMETHING_NEW: "in_review",
  };
  return Promise.all(
    Object.entries(cases).flatMap(([apple, ours]) =>
      ["appVersionState", "appStoreState"].map(async (field) => {
        const api = fakeApi({
          "GET /v1/apps/123/appStoreVersions": {
            data: [{ id: "v1", attributes: { versionString: "1.0.0", [field]: apple } }],
          },
        });
        assert.equal(await reviewState(api, "123", "1.0.0"), ours, `${field} ${apple}`);
      }),
    ),
  );
});

test("reviewState reads the older appStoreState name and fails when the version is missing", async () => {
  const old = fakeApi({
    "GET /v1/apps/123/appStoreVersions": {
      data: [{ id: "v1", attributes: { versionString: "1.0.0", appStoreState: "REJECTED" } }],
    },
  });
  assert.equal(await reviewState(old, "123", "1.0.0"), "rejected");
  const none = fakeApi({ "GET /v1/apps/123/appStoreVersions": { data: [] } });
  await assert.rejects(() => reviewState(none, "123", "1.0.0"), /version 1\.0\.0 was not found/);
});

const CONTACT = { firstName: "Ada", lastName: "Lovelace", phone: "+15550100", email: "ada@owner.test" };
const BASE = {
  configVersion: 0,
  apple: { info: { "en-US": { title: "App" } }, review: { demoRequired: true, notes: "Tap Sign in." } },
};

test("listingWithContact writes into the UK listing, and keeps an older US one", () => {
  const uk = { configVersion: 0, apple: { info: { "en-GB": { title: "App" } } } };
  const args = { contact: CONTACT, apiUrl: "https://a.example.dev", code: "123456", version: "1.0.0" };
  assert.equal(listingWithContact(uk, args).apple.info["en-GB"].supportUrl, "https://a.example.dev/support");
  const out = listingWithContact(BASE, args);
  assert.equal(out.apple.info["en-US"].supportUrl, "https://a.example.dev/support");
  assert.equal(out.apple.info["en-GB"], undefined);
});

test("listingWithContact adds the addresses, contact and demo sign-in without touching the input", () => {
  const before = JSON.stringify(BASE);
  const out = listingWithContact(BASE, {
    contact: CONTACT,
    apiUrl: "https://a.example.dev",
    code: "123456",
    version: "1.2.0",
  });
  assert.equal(JSON.stringify(BASE), before);
  const info = out.apple.info["en-US"];
  assert.equal(info.privacyPolicyUrl, "https://a.example.dev/privacy");
  assert.equal(info.supportUrl, "https://a.example.dev/support");
  assert.equal(out.apple.version, "1.2.0");
  assert.equal(info.title, "App");
  assert.deepEqual(
    { ...out.apple.review },
    {
      demoRequired: true,
      notes: "Tap Sign in.",
      firstName: "Ada",
      lastName: "Lovelace",
      phone: "+15550100",
      email: "ada@owner.test",
      demoUsername: "app-review@example.com",
      demoPassword: "123456",
    },
  );
});

test("listingWithContact leaves out the demo account when none is required", () => {
  const config = { ...BASE, apple: { ...BASE.apple, review: { demoRequired: false, notes: "n" } } };
  const out = listingWithContact(config, {
    contact: CONTACT,
    apiUrl: "https://a.example.dev",
    code: "123456",
    version: "1.2.0",
  });
  assert.equal("demoUsername" in out.apple.review, false);
  assert.equal("demoPassword" in out.apple.review, false);
});

test("listingWithContact says which contact field is missing without printing values", () => {
  const bad = { ...CONTACT, phone: "" };
  assert.throws(
    () => listingWithContact(BASE, { contact: bad, apiUrl: "https://a.example.dev", code: "123456", version: "1.2.0" }),
    (error) => /phone/.test(error.message) && !error.message.includes("ada@owner.test"),
  );
  assert.throws(() =>
    listingWithContact(BASE, { contact: null, apiUrl: "https://a.example.dev", code: "123456", version: "1.2.0" }),
  );
  assert.throws(
    () => listingWithContact(BASE, { contact: CONTACT, apiUrl: "http://x", code: "123456", version: "1.2.0" }),
    /address/,
  );
  assert.throws(
    () => listingWithContact(BASE, { contact: CONTACT, apiUrl: "https://a.example.dev", code: "12" }),
    /code/,
  );
});

test("listingWithContact needs a version that looks like 1.2.3", () => {
  for (const version of [undefined, "", "1.2", "v1.2.3"]) {
    assert.throws(
      () => listingWithContact(BASE, { contact: CONTACT, apiUrl: "https://a.example.dev", code: "123456", version }),
      /version/,
    );
  }
});
