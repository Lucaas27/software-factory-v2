/**
 * The commit the running image was built from. scripts/deploy.sh writes it into the image; any other value, or none,
 * reads as "unknown", so a stray variable can never pass for a commit.
 */
export function factoryCommit(env: Record<string, string | undefined> = process.env): string {
  const value = env.FACTORY_COMMIT?.trim().toLowerCase() ?? "";

  return /^[0-9a-f]{40}$/.test(value) ? value : "unknown";
}
