import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export async function backupDatabase(sourcePath, destinationPath) {
  if (!isAbsolute(sourcePath) || !isAbsolute(destinationPath)) {
    throw new Error("Source and destination must be absolute paths");
  }

  const source = new DatabaseSync(sourcePath, { readOnly: true });

  try {
    const file = await open(
      destinationPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await file.close();

    await backup(source, destinationPath);
    const copy = new DatabaseSync(destinationPath, { readOnly: true });

    try {
      const result = copy.prepare("PRAGMA integrity_check").all();

      if (result.length !== 1 || result[0].integrity_check !== "ok") {
        throw new Error("Backup integrity check failed");
      }
    } finally {
      copy.close();
    }
  } finally {
    source.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, destination, ...extra] = process.argv.slice(2);

  if (!source || !destination || extra.length > 0) {
    console.error("Usage: node scripts/backup.mjs <absolute-source> <new-absolute-destination>");
    process.exitCode = 1;
  } else {
    try {
      await backupDatabase(source, destination);
      console.log("SQLite backup completed and passed an integrity check.");
    } catch (error) {
      console.error("SQLite backup failed; any newly created destination may be incomplete.", error.message);
      process.exitCode = 1;
    }
  }
}
