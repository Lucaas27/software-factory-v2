import { z } from "zod";
import { designPath } from "../../goals/design-pack.ts";
import { RequestError } from "../http.ts";
import type { Context, Handler } from "./types.ts";

/**
 * Pages an agent wrote are opened in the owner's signed-in browser. Without scripts, forms or outside addresses, and
 * in an opaque origin, they can show a design but never act as the owner.
 */
export const designPagePolicy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

const contentTypes: Record<string, string> = {
  html: "text/html; charset=utf-8",
  md: "text/plain; charset=utf-8",
  json: "application/json",
  png: "image/png",
};

// One answer for every miss, so a page never tells whether a goal or a version exists.
const notFound = () => new RequestError(404, "not_found", "Not found");

export function designHandlers({ designs, goals }: Context): Handler {
  return async (action, _request, params) => {
    if (action !== "getDesignPage") {
      return undefined;
    }

    const goalId = z.string().uuid().safeParse(params.id);
    const version = /^v([1-9]\d{0,8})$/.exec(params.version ?? "");

    if (!designs || !goals || !goalId.success || !version) {
      throw notFound();
    }

    const goal = goals.get(goalId.data);

    // Only a draft's design is the owner's to look at. Approving or cancelling removes it; should that removal have
    // failed, it is still not served.
    if (goal?.state !== "draft" || goal.archived) {
      throw notFound();
    }

    const number = Number(version[1]);

    // The address ends without a slash once Next.js has tidied it, so relative links in the page need index.html in it.
    if (params.path === undefined) {
      if (!designs.file(goalId.data, number, "index.html")) {
        throw notFound();
      }

      return new Response(null, {
        status: 302,
        headers: { location: `/design/${goalId.data}/v${number}/index.html`, "cache-control": "private, no-store" },
      });
    }

    const path = designPath.safeParse(params.path);
    const bytes = path.success ? designs.file(goalId.data, number, path.data) : null;

    if (!path.success || !bytes) {
      throw notFound();
    }

    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-type": contentTypes[path.data.slice(path.data.lastIndexOf(".") + 1)] ?? "application/octet-stream",
        "content-security-policy": designPagePolicy,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
        "referrer-policy": "no-referrer",
      },
    });
  };
}
