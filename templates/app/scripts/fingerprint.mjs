// Hash of everything that changes the native app; only a change here needs a store build.
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFingerprintAsync } from "@expo/fingerprint";

export async function nativeFingerprint(projectRoot) {
  const { hash } = await createFingerprintAsync(projectRoot);
  return hash;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const root = process.argv[2] ?? fileURLToPath(new URL("../apps/mobile", import.meta.url));
  console.log(await nativeFingerprint(root));
}
