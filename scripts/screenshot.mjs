// factory-screenshot <url, folder or page.html> <file.png> [width] [height] [--size WIDTHxHEIGHT] [--scale N]
// Captures a page at phone size. A folder (such as a built web app) or a local page (such as one mockup of a design)
// is served from this process first. Without --scale, the capture is sharp, and smaller only when it would be too big.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const usage =
  "Usage: factory-screenshot <url, folder or page.html> <file.png> [width] [height] [--size WIDTHxHEIGHT] [--scale N]";

/** Reads the command line. Throws with the usage line when it makes no sense. */
export function parseArguments(argv) {
  const positional = [];
  let size;
  let scale;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    if (argument === "--size" || argument === "--scale") {
      const value = argv[++index];

      if (value === undefined) {
        throw new Error(`${argument} needs a value. ${usage}`);
      }

      if (argument === "--size") {
        const match = /^(\d{2,4})x(\d{2,4})$/.exec(value);

        if (!match) {
          throw new Error(`--size is WIDTHxHEIGHT, such as 390x844. ${usage}`);
        }

        size = [Number(match[1]), Number(match[2])];
      } else {
        scale = Number(value);

        if (![1, 2, 3].includes(scale)) {
          throw new Error(`--scale is 1, 2 or 3. ${usage}`);
        }
      }
    } else {
      positional.push(argument);
    }
  }

  const [source, file, width = "390", height = "844", ...extra] = positional;

  if (!source || !file || extra.length) {
    throw new Error(usage);
  }

  // Only web addresses and local files: any other scheme, such as file: or data:, is refused.
  const web = /^https?:\/\//i.test(source);

  if (!web && /^[a-z][a-z0-9+.-]*:/i.test(source)) {
    throw new Error(`Give an http(s) address or a local file or folder, not ${source.split(":")[0]}:. ${usage}`);
  }

  const [viewWidth, viewHeight] = size ?? [Number(width), Number(height)];

  if (!Number.isInteger(viewWidth) || !Number.isInteger(viewHeight) || viewWidth < 1 || viewHeight < 1) {
    throw new Error(`The width and height are whole numbers. ${usage}`);
  }

  return {
    source,
    web,
    file,
    width: viewWidth,
    height: viewHeight,
    // Sharp first; a second, smaller capture when the file would be over the factory's 1 MB limit.
    scales: scale ? [scale] : [2, 1],
  };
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

async function main(argv) {
  let options;

  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }

  let url = options.source;
  let server;

  if (!options.web) {
    const local = resolve(options.source);
    const found = await stat(local).catch(() => null);

    if (!found) {
      console.error(`${options.source} does not exist.`);
      process.exit(2);
    }

    // A single page is served from its folder, so its links to the other pages work too.
    const root = found.isDirectory() ? local : dirname(local);
    const page = found.isDirectory() ? "" : encodeURIComponent(basename(local));
    server = createServer(async (request, response) => {
      let path = join(root, normalize(decodeURIComponent(new URL(request.url, "http://x").pathname)));
      const file = await stat(path).catch(() => null);
      // A single-page app answers every unknown path with its index.
      if (!file?.isFile()) path = join(root, "index.html");
      response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
      createReadStream(path)
        .on("error", () => response.writeHead(404).end())
        .pipe(response);
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${server.address().port}/${page}`;
  }

  // Installed globally in the image, so it is not found from this file's folder.
  const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright");
  const browser = await chromium.launch();

  try {
    for (const deviceScaleFactor of options.scales) {
      const page = await browser.newPage({
        viewport: { width: options.width, height: options.height },
        deviceScaleFactor,
      });
      await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
      // Apps that draw on a canvas, such as Flutter's, paint after the network goes quiet.
      await page.waitForTimeout(3_000);
      await page.screenshot({ path: options.file });
      await page.close();
      if ((await stat(options.file)).size <= 1_048_576) break;
    }
  } finally {
    await browser.close();
    server?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
