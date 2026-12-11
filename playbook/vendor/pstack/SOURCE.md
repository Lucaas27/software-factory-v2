# PStack playbooks (adapted)

`bug-fix.md` and `feature.md` are adapted from `skills/poteto-mode/playbooks/` in
https://github.com/backnotprop/pstack at commit `9fa04c93a927f6e2adf50803acd227bfb55d77af` (2026-12-10). PStack is
MIT licensed: see `LICENSE` in this folder.

They are not verbatim. The originals named one vendor's models, one editor's commands and subagents and skills that
only exist in that editor. Here those are removed so any agent can follow them; the steps themselves are kept. A test
checks that no built-in playbook names a model, an editor or an agent-specific tool.

The factory shows the bug-fix playbook to `fix` jobs and the feature playbook to `feat` jobs (see `loadPlaybook` in
`src/workers/execution.ts`).
