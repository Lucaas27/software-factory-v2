# Local Git workspaces

`createLocalWorkspace` creates a new local branch and worktree from a full,
lowercase commit object ID in an existing trusted repository. The repository
path and controlled workspace root must be existing absolute directories;
they and the repository's common Git directory must not overlap. The job ID
is a single portable path component. The branch must be a new valid Git branch.
No clone, fetch, push, credentials, database integration, or cleanup is provided.

Worktrees share Git metadata and are **not a hostile-code sandbox**. Only use
trusted repositories and trusted users; protect both paths against concurrent
replacement or mutation. Git checkout can execute repository-configured filters
and other local Git behavior. Hooks and global/system Git configuration are
disabled for these commands, but this is not process isolation. Limit the
worker's filesystem and network access separately.
Git runs with a reduced environment, but repository-configured programs can
still access resources available to the worker. The command timeout does not
guarantee termination of descendant processes.

Each operation reserves the destination directory and never removes it, a
branch, or a worktree, including after failure. Git can leave partial state if
creation fails or times out. Inspect and reconcile it manually before retrying;
never assume failure means no changes. Existing paths and branches are not reused.
