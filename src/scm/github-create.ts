import { z } from "zod";
import type { ProjectRepository } from "../goals/new-project.ts";

// Creating a repository is done by the factory itself, on a person's approval. Agents never get this.

export class RepositoryNameTakenError extends Error {
  constructor() {
    super("You already have a repository with that name. Change the name and approve again.");
    this.name = "RepositoryNameTakenError";
  }
}

export class RepositoryCreationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryCreationError";
  }
}

const createdRepository = z.object({
  name: z.string(),
  default_branch: z.string(),
  owner: z.object({ login: z.string() }),
});

/** Creates a repository in the signed-in account, with a first commit so jobs have a branch to start from. */
export async function createGitHubRepository(
  repository: ProjectRepository,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<{ owner: string; name: string; defaultBranch: string }> {
  let response: Response;

  try {
    response = await fetcher("https://api.github.com/user/repos", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "software-factory",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({
        name: repository.name,
        description: repository.description,
        private: repository.private,
        auto_init: true,
      }),
    });
  } catch {
    throw new RepositoryCreationError("GitHub could not be reached. Nothing was created that we know of; try again.");
  }

  if (response.status === 422 && (await response.text()).includes("already exists")) {
    throw new RepositoryNameTakenError();
  }

  if (!response.ok) {
    throw new RepositoryCreationError(
      response.status === 401 || response.status === 403 || response.status === 404
        ? "GitHub did not allow this. Sign out, sign in with GitHub again, then approve."
        : `GitHub could not create the repository (${response.status}). Try again.`,
    );
  }

  const created = createdRepository.parse(await response.json());

  return { owner: created.owner.login, name: created.name, defaultBranch: created.default_branch };
}
