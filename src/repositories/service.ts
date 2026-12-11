import {
  type ListRepositoriesInput,
  listRepositoriesInput,
  type Repository,
  type RepositoryInput,
  type RepositoryPage,
  repositoryId,
  repositoryInput,
} from "./model.ts";

type RepositoryRegistry = {
  create(input: RepositoryInput): Repository;
  ensure(input: RepositoryInput): Repository;
  get(id: string): Repository | null;
  list(): Repository[];
  listPage(input?: ListRepositoriesInput): RepositoryPage;
};

export class RepositoryService {
  constructor(private readonly repositories: RepositoryRegistry) {}

  create(input: RepositoryInput): Repository {
    return this.repositories.create(repositoryInput.parse(input));
  }

  ensure(input: RepositoryInput): Repository {
    return this.repositories.ensure(repositoryInput.parse(input));
  }

  get(id: string): Repository | null {
    return this.repositories.get(repositoryId.parse(id));
  }

  list(): Repository[] {
    return this.repositories.list();
  }

  listPage(input: ListRepositoriesInput = {}): RepositoryPage {
    return this.repositories.listPage(listRepositoriesInput.parse(input));
  }
}
