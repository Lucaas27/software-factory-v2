import { Hono } from "hono";
import { privacyPage } from "./privacy.ts";
import { supportPage } from "./support.ts";

const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };

export const pagesRoute = new Hono<{ Bindings: { SUPPORT_EMAIL?: string } }>()
  .get("/privacy", (c) => c.body(privacyPage, 200, headers))
  .get("/support", (c) => c.body(supportPage(c.env.SUPPORT_EMAIL), 200, headers));
