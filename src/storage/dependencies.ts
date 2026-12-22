// When a job another one depends on counts as finished. Done is not enough while its GitHub pull request is still
// unmerged: the dependent job starts from the default branch and would not see that work. Rows from
// when Bitbucket was supported are not counted, because the factory cannot ask whether those were merged.

/** SQL for the unmerged pull request number of the job aliased `dep`, or NULL when there is none to wait for. */
export const unmergedPullRequest = `(
  SELECT delivery.pull_request_number
  FROM job_deliveries delivery
  JOIN repositories repository ON repository.id = dep.repository_id AND repository.provider = 'github'
  WHERE delivery.job_id = dep.id
    AND delivery.generation = (SELECT MAX(generation) FROM job_deliveries WHERE job_id = dep.id)
    AND delivery.status IN ('pull_request_open', 'not_merged')
)`;

/** SQL that is true while the job aliased `dep` still holds back the jobs that depend on it. */
export const dependencyUnmet = `(dep.state <> 'done' OR ${unmergedPullRequest} IS NOT NULL)`;
