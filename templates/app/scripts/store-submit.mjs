// What store-review.yml does against App Store Connect: find the app and its newest processed build, make the App Store
// version, set the free price, send the version to Apple's review, and read the review state later.
// Every call goes through one api() with a timeout. Error messages never hold the token, the key or the reviewer code.
import { createPrivateKey, sign } from "node:crypto";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const BASE = "https://api.appstoreconnect.apple.com";
const TIMEOUT_MS = 30_000;
const REVIEWER_EMAIL = "app-review@example.com";
const ADDRESS = /^https:\/\/[a-z0-9.-]{1,200}$/;
const CODE = /^\d{6}$/;
const APP_ID = /^\d{1,20}$/;
// A version Apple still lets us change. Anything else is in review, live or being processed.
const EDITABLE = new Set([
  "PREPARE_FOR_SUBMISSION",
  "READY_FOR_REVIEW",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
]);
// Both Apple's newer state names (appVersionState) and the older ones (appStoreState) are listed.
const REVIEW_STATES = {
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
};

const text = (value) => typeof value === "string" && value !== "";
const base64url = (value) => Buffer.from(value).toString("base64url");

function unexpected(what) {
  return new Error(`App Store Connect gave an unexpected answer: ${what}.`);
}

// An ES256 token for the App Store Connect API. It expires 15 minutes after `now` (a Date or milliseconds).
export function appStoreToken({ keyId, issuerId, privateKeyPem, now }) {
  const iat = Math.floor(Number(now) / 1000);
  const head = base64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const body = base64url(JSON.stringify({ iss: issuerId, iat, exp: iat + 900, aud: "appstoreconnect-v1" }));
  // ieee-p1363 gives the plain r and s numbers a JWT needs, not the DER form.
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), {
    key: createPrivateKey(privateKeyPem),
    dsaEncoding: "ieee-p1363",
  });
  return `${head}.${body}.${signature.toString("base64url")}`;
}

// The one place that talks to Apple. `body` is a plain object. An empty answer (204) is returned as null.
export function makeApi(fetchFn, token) {
  return async function api(path, init = {}) {
    const method = init.method ?? "GET";
    // The query is left out of messages; it can hold names the owner has not published yet.
    const shown = path.split("?")[0];
    let response;
    try {
      response = await fetchFn(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Error(`App Store Connect did not answer ${method} ${shown}.`);
    }
    const raw = await response.text().catch(() => "");
    let data = null;
    if (raw !== "") {
      try {
        data = JSON.parse(raw);
      } catch {
        if (response.ok) throw unexpected(`${method} ${shown} was not JSON`);
      }
    }
    if (!response.ok) {
      const first = Array.isArray(data?.errors) ? data.errors[0] : null;
      const why = text(first?.title) ? `: ${first.title}` : "";
      const message = `App Store Connect refused ${method} ${shown} (${response.status})${why}`.replaceAll(
        token,
        "[hidden]",
      );
      throw Object.assign(new Error(message.slice(0, 300)), { status: response.status });
    }
    return data;
  };
}

export async function findApp(api, bundleId) {
  const answer = await api(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=1`);
  if (!Array.isArray(answer?.data)) throw unexpected("the app list");
  const [app] = answer.data;
  if (!app) throw new Error(`The app ${bundleId} was not found in App Store Connect.`);
  if (!text(app.id)) throw unexpected("the app has no id");
  return { id: app.id };
}

// The newest processed build, optionally only one uploaded after `after` (an ISO time). Null when there is none.
// The version is the pre-release version the build belongs to, the same string the App Store version must carry.
export async function newestBuild(api, appId, after) {
  const query = `filter[app]=${appId}&filter[processingState]=VALID&sort=-uploadedDate&include=preReleaseVersion&limit=20`;
  const answer = await api(`/v1/builds?${query}`);
  if (!Array.isArray(answer?.data)) throw unexpected("the build list");
  const included = Array.isArray(answer.included) ? answer.included : [];
  const since = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  for (const build of answer.data) {
    if (build?.attributes?.expired === true) continue;
    const uploaded = Date.parse(build?.attributes?.uploadedDate ?? "");
    if (after && !(uploaded > since)) continue;
    const link = build?.relationships?.preReleaseVersion?.data;
    const pre = included.find((item) => item?.type === "preReleaseVersions" && item?.id === link?.id);
    if (!text(build.id) || !text(pre?.attributes?.version)) throw unexpected("a build has no id or version");
    return { id: build.id, version: pre.attributes.version };
  }
  return null;
}

const stateOf = (version) => version?.attributes?.appVersionState ?? version?.attributes?.appStoreState;

async function versionsOf(api, appId, versionString) {
  const query = `filter[platform]=IOS&filter[versionString]=${encodeURIComponent(versionString)}&limit=10`;
  const answer = await api(`/v1/apps/${appId}/appStoreVersions?${query}`);
  if (!Array.isArray(answer?.data)) throw unexpected("the version list");
  return answer.data.filter(
    (item) => item?.attributes?.versionString === versionString || !item?.attributes?.versionString,
  );
}

// Reuses the version when Apple still lets us change it, and makes it when it is missing.
export async function ensureVersion(api, appId, versionString) {
  const [existing] = await versionsOf(api, appId, versionString);
  if (existing) {
    const state = stateOf(existing);
    if (!text(existing.id) || !text(state)) throw unexpected("the version has no id or state");
    if (!EDITABLE.has(state)) {
      throw new Error(
        `Version ${versionString} is ${state} and cannot be changed. Release a build with a higher version.`,
      );
    }
    return { id: existing.id, state };
  }
  const created = await api("/v1/appStoreVersions", {
    method: "POST",
    body: {
      data: {
        type: "appStoreVersions",
        attributes: { platform: "IOS", versionString },
        relationships: { app: { data: { type: "apps", id: appId } } },
      },
    },
  });
  const state = stateOf(created?.data);
  if (!text(created?.data?.id)) throw unexpected("the new version has no id");
  return { id: created.data.id, state: text(state) ? state : "PREPARE_FOR_SUBMISSION" };
}

export async function attachBuild(api, versionId, buildId) {
  await api(`/v1/appStoreVersions/${versionId}/relationships/build`, {
    method: "PATCH",
    body: { data: { type: "builds", id: buildId } },
  });
}

// Sets the price to Free in the USA, only when the app has no price schedule yet. A paid price is the owner's to set.
// Returns true when it set the price. Unproven against Apple: the 404 for "no schedule" and the request shape.
export async function ensureFreePrice(api, appId) {
  try {
    await api(`/v1/apps/${appId}/appPriceSchedule`);
    return false;
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  const points = await api(`/v1/apps/${appId}/appPricePoints?filter[territory]=USA&limit=200`);
  if (!Array.isArray(points?.data)) throw unexpected("the price points");
  const free = points.data.find((point) => text(point?.id) && Number(point?.attributes?.customerPrice) === 0);
  if (!free)
    throw new Error("App Store Connect listed no free price point for the USA, so the free price was not set.");
  // Apple's placeholder id that ties the price in `included` to the schedule.
  const ref = `\${price1}`;
  await api("/v1/appPriceSchedules", {
    method: "POST",
    body: {
      data: {
        type: "appPriceSchedules",
        relationships: {
          app: { data: { type: "apps", id: appId } },
          baseTerritory: { data: { type: "territories", id: "USA" } },
          manualPrices: { data: [{ type: "appPrices", id: ref }] },
        },
      },
      included: [
        {
          type: "appPrices",
          id: ref,
          attributes: { startDate: null },
          relationships: { appPricePoint: { data: { type: "appPricePoints", id: free.id } } },
        },
      ],
    },
  });
  return true;
}

// `onNoAnswer` runs when the submit PATCH got no answer or a 5xx: Apple may have taken it. A 4xx means it took nothing.
export async function submitForReview(api, appId, versionId, onNoAnswer = () => {}) {
  // A run that stopped after making the submission leaves one waiting; it is reused, never doubled.
  // Unproven: the filter names, from Apple's documentation.
  const open = await api(
    `/v1/apps/${appId}/reviewSubmissions?filter[state]=READY_FOR_REVIEW&filter[platform]=IOS&limit=10`,
  );
  if (!Array.isArray(open?.data)) throw unexpected("the review submission list");
  let id = open.data.find((item) => text(item?.id))?.id;
  let hasItem = false;
  if (id) {
    const items = await api(`/v1/reviewSubmissions/${id}/items?include=appStoreVersion&limit=50`);
    if (!Array.isArray(items?.data)) throw unexpected("the review submission items");
    const ofVersion = (item) => item?.relationships?.appStoreVersion?.data?.id;
    hasItem = items.data.some((item) => ofVersion(item) === versionId);
    // An item for another version would go to review with this one. Apple documents removing an item
    // (DELETE /v1/reviewSubmissionItems/{id}); cancelling is for submissions that were already sent.
    for (const item of items.data) {
      // Items for other things (events, product pages) are not ours to remove.
      const other = ofVersion(item);
      if (!text(other) || other === versionId) continue;
      if (!text(item?.id)) throw unexpected("a review submission item has no id");
      await api(`/v1/reviewSubmissionItems/${item.id}`, { method: "DELETE" });
    }
  } else {
    const made = await api("/v1/reviewSubmissions", {
      method: "POST",
      body: {
        data: {
          type: "reviewSubmissions",
          attributes: { platform: "IOS" },
          relationships: { app: { data: { type: "apps", id: appId } } },
        },
      },
    });
    id = made?.data?.id;
    if (!text(id)) throw unexpected("the review submission has no id");
  }
  if (!hasItem) {
    await api("/v1/reviewSubmissionItems", {
      method: "POST",
      body: {
        data: {
          type: "reviewSubmissionItems",
          relationships: {
            reviewSubmission: { data: { type: "reviewSubmissions", id } },
            appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
          },
        },
      },
    });
  }
  try {
    await api(`/v1/reviewSubmissions/${id}`, {
      method: "PATCH",
      body: { data: { type: "reviewSubmissions", id, attributes: { submitted: true } } },
    });
  } catch (error) {
    if (!(error?.status >= 400 && error.status < 500)) onNoAnswer();
    throw error;
  }
}

// in_review, approved, rejected or cancelled. A state this script does not know counts as still in review.
export async function reviewState(api, appId, versionString) {
  const [version] = await versionsOf(api, appId, versionString);
  if (!version) throw new Error(`The App Store version ${versionString} was not found.`);
  const state = stateOf(version);
  if (!text(state)) throw unexpected("the version has no state");
  return REVIEW_STATES[state] ?? "in_review";
}

// True when the version is still one Apple lets us change and no submission of the app is waiting or in review.
// Anything else, even a state this script does not know, counts as maybe in review.
export async function neverSent(api, appId, versionString) {
  const [version] = await versionsOf(api, appId, versionString);
  if (!version) throw new Error(`The App Store version ${versionString} was not found.`);
  const state = stateOf(version);
  if (!text(state)) throw unexpected("the version has no state");
  if (!EDITABLE.has(state)) return false;
  const query = "filter[state]=WAITING_FOR_REVIEW,IN_REVIEW&filter[platform]=IOS&limit=10";
  const open = await api(`/v1/apps/${appId}/reviewSubmissions?${query}`);
  if (!Array.isArray(open?.data)) throw unexpected("the review submission list");
  return open.data.length === 0;
}

// A copy of the listing with what must never be committed: addresses, the contact and the reviewer's sign-in.
// Throws in plain words and never prints a value.
export function listingWithContact(config, { contact, apiUrl, code, version }) {
  if (!ADDRESS.test(apiUrl ?? "")) throw new Error("The API address is not a plain https address.");
  if (!CODE.test(code ?? "")) throw new Error("The reviewer code must be 6 digits.");
  for (const field of ["firstName", "lastName", "phone", "email"]) {
    if (!text(contact?.[field])) throw new Error(`The review contact has no ${field}.`);
  }
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version ?? "")) throw new Error("The version must look like 1.2.3.");
  const copy = structuredClone(config);
  // EAS Metadata otherwise takes the version from the app config; this keeps the listing on the build's version.
  copy.apple.version = version;
  const locale = copy.apple.info["en-GB"] || !copy.apple.info["en-US"] ? "en-GB" : "en-US";
  copy.apple.info[locale] ??= {};
  const info = copy.apple.info[locale];
  info.privacyPolicyUrl = `${apiUrl}/privacy`;
  info.supportUrl = `${apiUrl}/support`;
  copy.apple.review ??= {};
  const review = copy.apple.review;
  for (const field of ["firstName", "lastName", "phone", "email"]) review[field] = contact[field];
  if (review.demoRequired) {
    review.demoUsername = REVIEWER_EMAIL;
    review.demoPassword = code;
  }
  return copy;
}

function required(name) {
  const value = process.env[name];
  if (!text(value)) throw new Error(`${name} is not set.`);
  return value;
}

function connect() {
  const pem = readFileSync(required("ASC_KEY_FILE"), "utf8");
  const token = appStoreToken({
    keyId: required("ASC_KEY_ID"),
    issuerId: required("ASC_ISSUER"),
    privateKeyPem: pem,
    now: new Date(),
  });
  return makeApi(fetch, token);
}

// Each command prints one line of JSON for the workflow to read.
const commands = {
  // Whether a failed send never reached Apple's review, so the reviewer code can go. Unreadable or unsure is false.
  async unsent() {
    const api = connect();
    const app = await findApp(api, required("BUNDLE_ID"));
    return { appId: app.id, unsent: await neverSent(api, app.id, required("VERSION")) };
  },
  async build() {
    const api = connect();
    const app = await findApp(api, required("BUNDLE_ID"));
    const build = await newestBuild(api, app.id, process.env.AFTER ?? "");
    return build ? { appId: app.id, buildId: build.id, version: build.version } : { appId: app.id, waiting: true };
  },
  async version() {
    const version = await ensureVersion(connect(), required("APP_ID"), required("VERSION"));
    return { versionId: version.id, state: version.state };
  },
  async send() {
    const api = connect();
    const appId = required("APP_ID");
    await attachBuild(api, required("VERSION_ID"), required("BUILD_ID"));
    const priced = await ensureFreePrice(api, appId);
    // No answer to the PATCH leaves Apple's state unknown, so the workflow must keep the reviewer code.
    await submitForReview(api, appId, required("VERSION_ID"), () => {
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "submit_sent=true\n");
    });
    return { priced };
  },
  async state() {
    const api = connect();
    const app = await findApp(api, required("BUNDLE_ID"));
    return { appId: app.id, state: await reviewState(api, app.id, required("VERSION")) };
  },
  // Writes the temporary listing. The reviewer code and the contact come from the environment, never from arguments.
  async listing() {
    const [, , , from, to] = process.argv;
    const config = JSON.parse(readFileSync(from, "utf8"));
    const contact = JSON.parse(required("APP_REVIEW_CONTACT"));
    writeFileSync(
      to,
      JSON.stringify(
        listingWithContact(config, {
          contact,
          apiUrl: required("API_URL"),
          code: required("REVIEW_CODE"),
          version: required("VERSION"),
        }),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    return { written: true };
  },
};

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const command = commands[process.argv[2]];
  if (!command) {
    console.error("usage: store-submit.mjs build | version | send | state | listing <from> <to>");
    process.exit(2);
  }
  try {
    const result = await command();
    if (result.appId !== undefined && !APP_ID.test(result.appId)) throw unexpected("the app id is not digits");
    console.log(JSON.stringify(result));
  } catch (error) {
    // A bad contact JSON would put its text in a SyntaxError message, so only fixed words are printed for those.
    console.error(error instanceof SyntaxError ? "A JSON value could not be read." : error.message);
    process.exit(1);
  }
}
