import { access, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const resultSchema = z.object({
  ok: z.boolean(),
  commit: z.string().nullable(),
  summary: z.string(),
  finishedAt: z.string(),
});

// Slack's own markup (<!channel>, <url|text>) and its escapes; a reason from the log is shown as plain text.
const markup = /[<>&]/g;
const maxReason = 200;

/**
 * Tells the owner how the last automatic deploy went. The server's deploy service leaves result.json in the data
 * folder. It is first moved aside to result.telling.json, so a deploy that finishes meanwhile leaves a new result.json
 * instead of being renamed away unread; once told, it becomes result.told.json. If Slack fails, the moved-aside result
 * is told on the next round.
 */
export async function announceDeploy({
  dataDir,
  post,
}: {
  dataDir: string;
  post: (text: string) => Promise<void>;
}): Promise<void> {
  const folder = join(dataDir, "deploy");
  const telling = join(folder, "result.telling.json");

  if (!(await exists(telling))) {
    try {
      await rename(join(folder, "result.json"), telling);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }

      throw error;
    }
  }

  await post(message(await readFile(telling, "utf8")));
  await rename(telling, join(folder, "result.told.json"));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function message(text: string): string {
  let parsed: z.infer<typeof resultSchema>;

  try {
    parsed = resultSchema.parse(JSON.parse(text));
  } catch {
    return "The factory deploy finished, but its result could not be read. Look at the server's log.";
  }

  if (parsed.ok) {
    const commit = parsed.commit && /^[0-9a-f]{7,40}$/.test(parsed.commit) ? parsed.commit.slice(0, 7) : "main";

    return `The factory was deployed: ${commit} is running.`;
  }

  const reason = parsed.summary
    .replace(/^DEPLOY FAILED:\s*/, "")
    .replace(markup, "")
    .replace(/\s+/g, " ")
    .trim();
  const cut = reason.length > maxReason ? `${reason.slice(0, maxReason - 1)}…` : reason;

  return `The factory deploy failed: ${cut || "the server's log says why"}`;
}
