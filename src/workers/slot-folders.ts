import { join } from "node:path";
import { agentDirectory } from "../agents/agent-user.ts";
import { slotPaths } from "../agents/slots.ts";

/** Where the image installs Flutter. A slot works with a copy of its own, which its user may change. */
export const flutterDirectory = "/opt/flutter";

const homeNames = ["claude", "codex", "copilot", "verifier", "git"] as const;
export type HomeName = (typeof homeNames)[number];

/** Where one lane's jobs work. Without slots every lane shares the same folders. */
export function workFolders(options: { dataDir: string; slot: number; path: string; writable: string | undefined }) {
  const slot = slotPaths(options.slot);
  const shared = process.env.FACTORY_SHARED_DIR;
  const root = slot?.root ?? agentDirectory() ?? join(options.dataDir, "worker");
  const ownFlutter = (value: string) =>
    slot ? value.replaceAll(`${flutterDirectory}/`, `${join(slot.root, "flutter")}/`) : value;

  return {
    root,
    homes: Object.fromEntries(homeNames.map((name) => [name, join(root, "home", name)])) as Record<HomeName, string>,
    temp: join(root, "tmp"),
    repositories: join(root, "repositories"),
    workspaces: join(root, "workspaces"),
    path: ownFlutter(options.path),
    own: ownFlutter,
    writable: options.writable === undefined ? undefined : ownFlutter(options.writable),
    // Copies of repositories that only this slot's user may read; the commit hook is the same for every slot.
    ...(agentDirectory() && shared ? { mirrorsDir: join(slot?.shared ?? shared, "mirrors"), hooksDir: shared } : {}),
  };
}
