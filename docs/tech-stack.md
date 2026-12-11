# Technology stack

| Area | Choice | Notes |
| --- | --- | --- |
| Runtime | Node.js 24, TypeScript, npm | Worker code must be type-strip safe: no enums, parameter properties or namespaces. |
| Dashboard and API | Next.js, React, Tailwind CSS, shadcn-style components | Components live in the repo (`src/components/ui`); no hosted service. |
| Storage | SQLite through `node:sqlite` | Marked experimental by Node. WAL mode, numbered migrations, one store class per area. |
| Validation | Zod | Every request body and every database row is parsed. |
| Live updates | Server-sent events | No WebSocket. |
| Auth | GitHub OAuth or OIDC, `jose` | Allowlisted identities, hashed session tokens. |
| Agents | Claude Code, Codex, GitHub Copilot CLI | Run by the worker as child processes. |
| Source control | GitHub and Bitbucket Cloud | GitHub: issues, pull requests, auto-merge, releases. Bitbucket: pull requests only. |
| Tests | Vitest | Fake CLIs and real local Git; no DOM, components render to static markup. |
| Lint and format | Biome | `npm run lint` checks, `npm run format` fixes; CI runs the check. |
| Deployment | `npm run local -- --sign-in` behind an HTTPS proxy (in use), or Docker Compose with Caddy (prepared, unverified) | See [deployment](deployment.md). |

Not used: Supabase, Vercel, Upstash, Redis or an external queue. Identity, source-control and AI providers are external
services where a feature needs them. Pin dependencies exactly and install with `--no-audit --ignore-scripts`.
