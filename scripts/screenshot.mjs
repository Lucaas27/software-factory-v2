// factory-screenshot <url or folder> <file.png> [width] [height]
// Captures a page at phone size. A folder (such as a built web app) is served from this process first.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join, normalize, resolve } from "node:path";

const [source, file, width = "390", height = "844"] = process.argv.slice(2);

if (!source || !file) {
  console.error("Usage: factory-screenshot <url or folder> <file.png> [width] [height]");
  process.exit(2);
}

const types = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

let url = source;
let server;

if (!/^https?:\/\//.test(source)) {
  const root = resolve(source);
  server = createServer(async (request, response) => {
    let path = join(root, normalize(decodeURIComponent(new URL(request.url, "http://x").pathname)));
    const found = await stat(path).catch(() => null);
    // A single-page app answers every unknown path with its index.
    if (!found?.isFile()) path = join(root, "index.html");
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    createReadStream(path)
      .on("error", () => response.writeHead(404).end())
      .pipe(response);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${server.address().port}/`;
}

// Installed globally in the image, so it is not found from this file's folder.
const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright");
const browser = await chromium.launch();

try {
  // Sharp first; a second, smaller capture when the file would be over the factory's 1 MB limit.
  for (const deviceScaleFactor of [2, 1]) {
    const page = await browser.newPage({
      viewport: { width: Number(width), height: Number(height) },
      deviceScaleFactor,
    });
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    // Apps that draw on a canvas, such as Flutter's, paint after the network goes quiet.
    await page.waitForTimeout(3_000);
    await page.screenshot({ path: file });
    await page.close();
    if ((await stat(file)).size <= 1_048_576) break;
  }
} finally {
  await browser.close();
  server?.close();
}
