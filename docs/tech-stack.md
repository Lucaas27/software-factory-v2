# Technology stack

This is the approved target stack. Items marked as planned are not yet
implemented or verified in a deployment.

| Area | Technology | Status |
| --- | --- | --- |
| Runtime and language | Node.js 24.14.1, TypeScript, npm | In use |
| Validation | Zod | In use |
| Persistence | SQLite via `node:sqlite` | In use for job data |
| Dashboard | Next.js, React, Tailwind CSS and shadcn/ui | Authenticated dashboard and live job-state updates; integration in progress |
| Control plane | Modular monolith with REST APIs and server-sent events | Job, repository and worker APIs and per-job event streams implemented |
| Authentication | GitHub OAuth and generic OIDC, `jose` | Provider verification, browser sessions and dashboard access implemented |
| Workers | Node processes, Git and provider CLIs | POSIX bootstrap and Linux execution tested with a fake CLI; real CLIs unverified |
| Source control | GitHub and Bitbucket Cloud integrations | Repository registry and read adapters implemented |
| AI providers | Claude Code, Codex and GitHub Copilot CLI | CLI runner primitives implemented; execution integration in progress |
| Deployment | Docker Compose and Caddy for HTTPS | Prepared; fresh registry-backed image build unverified |
| Testing | Vitest 5.1.2 and TypeScript 5.9.3 | In use |

shadcn/ui components are maintained as project source; they do not require a
hosted service. Add component dependencies only when needed. The dashboard and
control plane are intended to run together; workers can run on the VPS or on
the owner's trusted machine. A separate restricted worker is planned for each;
process separation alone is not a security sandbox.

SQLite is the factory's job authority, not a cache of source-control issues.
The installed Node version marks `node:sqlite` experimental. Verify its
production suitability, backup and restore behavior before deployment.

Run `npm test` for Vitest and `npm run typecheck` for the TypeScript check.
Pin and verify new dependencies when they are introduced; the public npm
lockfile and optional private-registry route are not yet verified with a fresh
online VPS installation.

Supabase, Vercel, Upstash, Redis and an external message queue are not part of
the target deployment. GitHub, Bitbucket, identity and AI providers remain
external services when their respective features are used.
