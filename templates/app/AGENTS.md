# Rules for agents working in this repository

These are the factory's app rules in short. The full text is `playbook/app.md` in the factory; the rule names below
are the same.

- Write a failing test first. Run it, see it fail for the right reason, then write the code. Show the failing run.
- A pull request that changes code changes a test, unless its title starts with `docs:` or `style:`.
- Do not mock this app's own code. Fakes only for payments, AI and email (email through the `mailer` interface).
- Features live in `src/features/<feature>/`: `*.screen.tsx` thin, `use-*.ts`, `*.logic.ts`, tests beside them.
- Business rules only in `*.logic.ts` or `packages/shared`.
- Data shapes only in `packages/shared`, with zod.
- The database only in `apps/api`, through numbered migrations that only add (new tables, columns, indexes, seed rows). `npm run check` refuses drop, rename, delete and update. Remove or rename in a later release, once no running code uses the old shape.
- No import of another feature's files. Share through `packages/shared` or `packages/ui`.
- The developer screens exist and are left out of production. `@app/shared/dev` is reached only through `devEnabled()` or the dev screen, never for real data.
- Build to `design/` and match the approved mockups. Never change `design/`.
- Data on the phone first: goal 1 uses sample data and no API calls.
- Run `npm run check` before you finish. It must pass.
- No secrets in the repository.
