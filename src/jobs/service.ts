import {
  type GithubSnapshotInput,
  githubSnapshotInput,
  type Job,
  type JobInput,
  type JobPage,
  type ListJobsInput,
  type ManualJobInput,
  manualJobInput,
} from "./model.ts";

type JobRepository = {
  create(input: JobInput): { job: Job; imported: boolean };
  get(id: string): Job | null;
  list(input?: ListJobsInput): JobPage;
};

export class JobService {
  private readonly jobs: JobRepository;

  constructor(jobs: JobRepository) {
    this.jobs = jobs;
  }

  create(input: ManualJobInput): Job {
    return this.jobs.create(manualJobInput.parse(input)).job;
  }

  importGithubSnapshot(input: GithubSnapshotInput): { job: Job; imported: boolean } {
    return this.jobs.create(githubSnapshotInput.parse(input));
  }

  get(id: string): Job | null {
    return this.jobs.get(id);
  }

  list(input?: ListJobsInput): JobPage {
    return this.jobs.list(input);
  }
}
