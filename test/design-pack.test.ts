import { expect, test } from "vitest";
import {
  designFileProblem,
  designLimits,
  designPackProblem,
  designPackProblems,
  designPath,
  requiredDesignFiles,
  screenCount,
} from "../src/goals/design-pack.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const page = (body: string) => encode(`<!doctype html><style>p{}</style>${body}`);
const pack = (extra: Record<string, string> = {}) =>
  Object.entries({
    "index.html": '<a href="home.html">Home</a>',
    "home.html": "<p>Hi</p>",
    "brief.md": "#",
    "flow.md": "#",
    "style.md": "#",
    "tokens.json": "{}",
    ...extra,
  }).map(([path, text]) => ({ path, bytes: encode(text) }));
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

test("the limits and required files are the spec's", () => {
  expect(designLimits).toEqual({ files: 40, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024 });
  expect(requiredDesignFiles).toEqual(["index.html", "brief.md", "flow.md", "style.md", "tokens.json"]);
});

test("accepts a plain pack, with pictures and local links", () => {
  expect(designPackProblem(pack())).toBeNull();
  const text = "<p>Fish &amp; chips &lt;3 &gt; &quot;tea&quot; &apos;s&nbsp;day</p>";
  expect(designFileProblem("home.html", page(text))).toBeNull();
  const local = '<a href="#top">Top</a><img src="shots/home.png"><p style="background:url(shots/home.png)">';
  expect(designPackProblem([...pack({ "home.html": local }), { path: "shots/home.png", bytes: png }])).toBeNull();
});

test("needs every required file", () => {
  expect(designPackProblem(pack().filter((file) => file.path !== "flow.md"))).toMatch(/flow\.md/);
});

test.each([
  "<SCRIPT>x</SCRIPT>",
  '<p oNcLiCk="x">',
  '<p/onclick="x">',
  '<p class="a"onclick="x">',
  '<a href="javascript:x">',
  '<a href="java\tscript:x">',
  '<a href="data:text/html,x">',
  "<form>",
  "<iframe>",
  "<frameset>",
  "<object>",
  "<embed>",
  '<base href="/">',
  '<meta http-equiv="refresh">',
  '<img src="https://x">',
  "<img src=http://x>",
  '<img srcset="a.png 1x, https://x 2x">',
  '<a href="//x">',
  '<a href="\\\\x">',
  '<p style="background:url(//x)">',
  "<style>p{background:url('https://x')}</style>",
  "<style>@import 'x';</style>",
  '<a href="javascript&colon;alert(1)">',
  '<a href="java&Tab;script:x">',
  '<a href="&#104;ttps://x">',
  '<a href="&sol;&sol;x">',
  '<p style="background:url(\\68ttps://x)">',
  '<p style="background:url(\\https://x)">',
  '<a href="\x01https://x">',
])("refuses the page %s", (html) => {
  expect(designFileProblem("home.html", page(html))).toMatch(/home\.html/);
});

test.each(["../x.html", "a/b.html", "Home.html", "x.js", "shots/x.jpg", "shots/../x.png", "-x.md", ".md", ""])(
  "refuses the path %j",
  (path) => {
    expect(designPath.safeParse(path).success).toBe(false);
    expect(designFileProblem(path, page(""))).not.toBeNull();
  },
);

test.each(["index.html", "sign-in.html", "brief.md", "tokens.json", "shots/home-2.png"])(
  "allows the path %s",
  (path) => {
    expect(designPath.parse(path)).toBe(path);
  },
);

test("refuses a png that is not a png", () => {
  expect(designFileProblem("shots/home.png", page(""))).toMatch(/picture/);
  expect(designFileProblem("shots/home.png", png)).toBeNull();
});

test("tokens.json must be JSON", () => {
  expect(designFileProblem("tokens.json", encode("{color:"))).toMatch(/tokens\.json/);
});

test("refuses a file over 512 KB", () => {
  expect(designFileProblem("brief.md", new Uint8Array(designLimits.fileBytes + 1))).toMatch(/512 KB/);
});

test("refuses more than 40 files", () => {
  const extra = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`p${i}.md`, "#"]));
  expect(designPackProblem(pack(extra))).toMatch(/40/);
});

test("refuses the same path twice", () => {
  expect(designPackProblem([...pack(), ...pack().slice(0, 1)])).toMatch(/index\.html/);
});

test("refuses more than 4 MB in all", () => {
  const big = Array.from({ length: 9 }, (_, i) => ({ path: `p${i}.md`, bytes: new Uint8Array(500 * 1024) }));
  expect(designPackProblem([...pack(), ...big])).toMatch(/4 MB/);
});

test("a bad page in a pack is named", () => {
  expect(designPackProblem(pack({ "home.html": "<script>x</script>" }))).toMatch(/home\.html/);
});

test("counts screens: pages other than the index", () => {
  expect(screenCount(pack({ "log.html": "" }))).toBe(2);
});

test("counts screens without their empty, loading and error pages or their shots", () => {
  const screens = ["today", "log", "week", "streak", "settings"];
  const files = [
    ...["index.html", "brief.md", "flow.md", "style.md", "tokens.json"],
    ...screens.map((screen) => `${screen}.html`),
    ...["today", "log", "week", "streak"].flatMap((screen) =>
      ["empty", "loading", "error"].map((state) => `${screen}-${state}.html`),
    ),
    ...screens.map((screen) => `shots/${screen}.png`),
  ].map((path) => ({ path }));

  expect(screenCount(files)).toBe(5);
});

test("every problem of a pack is listed, so it can be fixed in one go; the first is designPackProblem's", () => {
  const files = pack({ "home.html": "<script>x</script>", "list.html": '<p onclick="x">Hi</p>' }).filter(
    (file) => file.path !== "flow.md",
  );
  const problems = designPackProblems(files);

  expect(problems).toHaveLength(3);
  expect(problems[0]).toContain("home.html has a script");
  expect(problems[1]).toContain("list.html has an event attribute");
  expect(problems[2]).toBe("The design is missing flow.md.");
  expect(designPackProblem(files)).toBe(problems[0]);
  expect(designPackProblems(pack())).toEqual([]);
});
