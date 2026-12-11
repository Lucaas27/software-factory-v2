import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const CURRENT_VERSION = 43;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  let inTransaction = false;

  try {
    // Write-ahead mode lets reads go on while a write is under way. It is kept in the file, so it is set once and then
    // stays; NORMAL syncing is the safe pairing for it (a crash can lose the last commit, never corrupt the file).
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;

    const { user_version: version } = z
      .object({ user_version: z.number().int().min(0) })
      .parse(db.prepare("PRAGMA user_version").get());

    if (version > CURRENT_VERSION) {
      throw new Error(`Unsupported database version: ${version}`);
    }

    if (version < 1) {
      db.exec(`
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          repository_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'copilot')),
          worker_id TEXT,
          state TEXT NOT NULL CHECK (
            state IN ('queued', 'claimed', 'working', 'waiting', 'verifying',
                      'ready', 'done', 'failed', 'stopped', 'interrupted')
          ),
          version INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX jobs_created ON jobs(created_at, id);
        CREATE TABLE external_issues (
          repository_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          external_id TEXT NOT NULL,
          url TEXT NOT NULL,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          PRIMARY KEY (repository_id, provider, external_id)
        );
        CREATE TABLE job_events (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          sequence INTEGER NOT NULL,
          type TEXT NOT NULL,
          data TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (job_id, sequence)
        );
      `);
    }

    if (version < 2) {
      db.exec(`
        CREATE TABLE auth_sessions (
          token_hash TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('github', 'oidc')),
          subject TEXT NOT NULL,
          issuer TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          CHECK (
            (provider = 'github' AND issuer IS NULL) OR
            (provider = 'oidc' AND issuer IS NOT NULL)
          )
        );
        CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);
      `);
    }

    if (version < 3) {
      db.exec(`
        CREATE TABLE job_attempts (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL CHECK (generation > 0),
          worker_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (
            state IN ('claimed', 'working', 'waiting', 'verifying', 'ready', 'failed', 'interrupted')
          ),
          lease_expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (job_id, generation),
          UNIQUE (worker_id, request_id)
        );
        CREATE UNIQUE INDEX job_attempts_one_active ON job_attempts(job_id)
          WHERE state IN ('claimed', 'working', 'waiting', 'verifying');
        CREATE INDEX job_attempts_expiry ON job_attempts(lease_expires_at)
          WHERE state IN ('claimed', 'working', 'waiting', 'verifying');
      `);
    }

    if (version < 4) {
      db.exec(`
        CREATE TABLE workers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          providers TEXT NOT NULL,
          credential_hash TEXT UNIQUE,
          created_at INTEGER NOT NULL,
          revoked_at INTEGER
        );
        CREATE TABLE worker_enrollments (
          token_hash TEXT PRIMARY KEY,
          worker_id TEXT NOT NULL UNIQUE REFERENCES workers(id),
          expires_at INTEGER NOT NULL,
          consumed_at INTEGER
        );
        CREATE INDEX worker_enrollments_expiry ON worker_enrollments(expires_at);
      `);
    }

    if (version < 5) {
      db.exec(`
        CREATE TABLE auth_configuration (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          fingerprint TEXT NOT NULL
        );
      `);
    }

    if (version < 6) {
      db.exec(`
        CREATE TABLE repositories (
          id TEXT PRIMARY KEY NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('github', 'bitbucket')),
          owner TEXT NOT NULL COLLATE NOCASE,
          name TEXT NOT NULL COLLATE NOCASE,
          default_branch TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (provider, owner, name)
        );
      `);
    }

    if (version < 7) {
      db.exec(`
        CREATE TABLE manual_job_requests (
          request_id TEXT PRIMARY KEY NOT NULL,
          payload TEXT NOT NULL,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          job_snapshot TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX manual_job_requests_expiry ON manual_job_requests(expires_at);
      `);
    }

    if (version < 8) {
      db.exec(`
        CREATE TABLE execution_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL CHECK (version >= 1),
          max_concurrent INTEGER NOT NULL CHECK (max_concurrent BETWEEN 1 AND 32),
          enabled_providers TEXT NOT NULL CHECK (json_valid(enabled_providers)),
          delivery_mode TEXT NOT NULL CHECK (delivery_mode = 'manual')
        );
        INSERT INTO execution_settings (id, version, max_concurrent, enabled_providers, delivery_mode)
        VALUES (1, 1, 2, '["claude","codex","copilot"]', 'manual');
      `);
    }

    // Tests and restored backups may present a newer schema under an older version number.
    const hasChangeType = db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'change_type'").get();

    if (version < 9 && !hasChangeType) {
      db.exec(`
        ALTER TABLE jobs ADD COLUMN change_type TEXT NOT NULL DEFAULT 'chore' CHECK (
          change_type IN ('feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'style', 'revert')
        );
      `);
    }

    if (version < 10) {
      // Delivery policy: widen the settings check, add a per-repository override, record the policy that
      // applied to each attempt and store what an attempt delivered. Each step tolerates an existing column.
      const hasColumn = (table: string, column: string) => Boolean(
        db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column),
      );

      db.exec(`
        CREATE TABLE execution_settings_v10 (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL CHECK (version >= 1),
          max_concurrent INTEGER NOT NULL CHECK (max_concurrent BETWEEN 1 AND 32),
          enabled_providers TEXT NOT NULL CHECK (json_valid(enabled_providers)),
          delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('manual', 'open_pr', 'auto_merge'))
        );
        INSERT INTO execution_settings_v10
          SELECT id, version, max_concurrent, enabled_providers, delivery_mode FROM execution_settings;
        DROP TABLE execution_settings;
        ALTER TABLE execution_settings_v10 RENAME TO execution_settings;
      `);

      if (!hasColumn("repositories", "delivery_mode")) {
        db.exec(`
          ALTER TABLE repositories ADD COLUMN delivery_mode TEXT
            CHECK (delivery_mode IS NULL OR delivery_mode IN ('manual', 'open_pr', 'auto_merge'));
        `);
      }

      if (!hasColumn("job_attempts", "delivery_mode")) {
        db.exec(`
          ALTER TABLE job_attempts ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'manual'
            CHECK (delivery_mode IN ('manual', 'open_pr', 'auto_merge'));
        `);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS job_deliveries (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL CHECK (generation > 0),
          status TEXT NOT NULL CHECK (status IN ('no_changes', 'pull_request_open', 'merged', 'not_merged', 'failed')),
          branch TEXT NOT NULL,
          head_sha TEXT,
          pull_request_url TEXT,
          pull_request_number INTEGER,
          detail TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (job_id, generation)
        );
      `);
    }

    if (version < 11 && !db.prepare("SELECT 1 FROM pragma_table_info('execution_settings') WHERE name = 'max_attempts'").get()) {
      db.exec(`
        ALTER TABLE execution_settings ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3
          CHECK (max_attempts BETWEEN 1 AND 20);
      `);
    }

    if (version < 12) {
      // Per-job environment variables, sealed with FACTORY_SECRET_KEY. The value never appears in plain text.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_environment (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          name TEXT NOT NULL,
          sealed TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (job_id, name)
        );
      `);
    }

    if (version < 13) {
      // Plain-language progress notes. Kept apart from job_events, whose sequence is the job version.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('worker', 'agent')),
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS job_notes_job ON job_notes (job_id, id);
      `);
    }

    if (version < 14) {
      // Questions an agent asked and the answers a person gave.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_questions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL,
          question TEXT NOT NULL,
          asked_at INTEGER NOT NULL,
          answer TEXT,
          answered_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS job_questions_job ON job_questions (job_id, id);
      `);
    }

    if (version < 15) {
      // A job waits for the jobs listed here. No worker claims it until each one is done.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_dependencies (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          depends_on_job_id TEXT NOT NULL REFERENCES jobs(id),
          PRIMARY KEY (job_id, depends_on_job_id),
          CHECK (job_id <> depends_on_job_id)
        );
        CREATE INDEX IF NOT EXISTS job_dependencies_target ON job_dependencies (depends_on_job_id);
      `);
    }

    if (version < 16) {
      const hasColumn = (table: string, column: string) => Boolean(
        db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column),
      );

      // A held job is queued but not claimed until a person releases it. A disabled repository stays in
      // the database with its history and is hidden from the repository dropdown.
      if (!hasColumn("jobs", "held")) {
        db.exec("ALTER TABLE jobs ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1))");
      }

      if (!hasColumn("repositories", "enabled")) {
        db.exec("ALTER TABLE repositories ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))");
      }

      db.exec("CREATE INDEX IF NOT EXISTS jobs_repository_created ON jobs (repository_id, created_at, id)");
    }

    if (version < 17) {
      // Proof that a change works: screenshots and text the agent saved, uploaded by the worker.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_proofs (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL,
          name TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('image', 'text')),
          type TEXT NOT NULL,
          size INTEGER NOT NULL,
          content BLOB NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (job_id, generation, name)
        );
        CREATE INDEX IF NOT EXISTS job_proofs_job ON job_proofs (job_id, created_at);
      `);
    }

    if (version < 18) {
      // What each agent run used, as the agent's own CLI reported it. Cost is empty when it reports none.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_usage (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL,
          provider TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cache_read_tokens INTEGER NOT NULL,
          cache_write_tokens INTEGER NOT NULL,
          cost_usd REAL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS job_usage_created ON job_usage (created_at);
        CREATE INDEX IF NOT EXISTS job_usage_job ON job_usage (job_id);
      `);
    }

    if (version < 19) {
      // Tokens entered in Settings instead of the environment. Values are sealed with FACTORY_SECRET_KEY.
      db.exec(`
        CREATE TABLE IF NOT EXISTS stored_tokens (
          name TEXT PRIMARY KEY CHECK (name IN ('claude_oauth', 'github_read', 'github_publish', 'bitbucket_publish')),
          sealed TEXT NOT NULL,
          hint TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    }

    if (version < 20) {
      // Why a job is in review: what the agent was unsure about, and the feedback a person sent back with.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_review_notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          generation INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('unsure', 'rework')),
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS job_review_notes_job ON job_review_notes (job_id, id);
      `);
    }

    if (version < 21) {
      // Commands that must pass before a job reaches Review, as a JSON array of strings.
      const columns = db.prepare("PRAGMA table_info(repositories)").all() as { name: string }[];

      if (!columns.some((column) => column.name === "checks")) {
        db.exec("ALTER TABLE repositories ADD COLUMN checks TEXT NOT NULL DEFAULT '[]'");
      }
    }

    if (version < 22) {
      // What people did in the dashboard besides moving jobs (those are in job_events): settings, repositories,
      // tokens, releases, answers. Never holds secret values.
      db.exec(`
        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          actor TEXT NOT NULL CHECK (actor IN ('you', 'worker', 'factory')),
          action TEXT NOT NULL,
          summary TEXT NOT NULL,
          job_id TEXT,
          repository_id TEXT
        );
        CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log (at);
      `);
    }

    if (version < 23) {
      // Instructions written for a repository on the Playbooks page, added to every job's playbook there.
      const columns = db.prepare("PRAGMA table_info(repositories)").all() as { name: string }[];

      if (!columns.some((column) => column.name === "playbook")) {
        db.exec("ALTER TABLE repositories ADD COLUMN playbook TEXT NOT NULL DEFAULT ''");
      }
    }

    if (version < 24) {
      // Goals: a person's aim for a repository, planned into jobs by a planner job and approved by the person.
      db.exec(`
        CREATE TABLE IF NOT EXISTS goals (
          id TEXT PRIMARY KEY,
          repository_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          provider TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('draft', 'approved', 'cancelled')),
          planner_job_id TEXT REFERENCES jobs(id),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS goals_repository ON goals (repository_id, created_at);
        CREATE INDEX IF NOT EXISTS goals_planner ON goals (planner_job_id);
        CREATE TABLE IF NOT EXISTS goal_plans (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          goal_id TEXT NOT NULL REFERENCES goals(id),
          job_id TEXT NOT NULL REFERENCES jobs(id),
          generation INTEGER NOT NULL,
          plan TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS goal_plans_goal ON goal_plans (goal_id, id);
      `);
      const jobColumns = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];

      if (!jobColumns.some((column) => column.name === "goal_id")) {
        // The goal a job was planned for, set when a plan is approved.
        db.exec("ALTER TABLE jobs ADD COLUMN goal_id TEXT");
      }
    }

    if (version < 25) {
      // The goal chat: the person's messages and the planner's replies (each plan's summary).
      db.exec(`
        CREATE TABLE IF NOT EXISTS goal_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          goal_id TEXT NOT NULL REFERENCES goals(id),
          author TEXT NOT NULL CHECK (author IN ('you', 'planner')),
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS goal_messages_goal ON goal_messages (goal_id, id);
      `);
    }

    if (version < 26) {
      // The Reference page: decisions agents and people record, and notes people write. Agents read them.
      db.exec(`
        CREATE TABLE IF NOT EXISTS decisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repository_id TEXT NOT NULL REFERENCES repositories(id),
          job_id TEXT REFERENCES jobs(id),
          kind TEXT NOT NULL CHECK (kind IN ('decision', 'note')),
          author TEXT NOT NULL CHECK (author IN ('agent', 'you')),
          title TEXT NOT NULL,
          context TEXT NOT NULL,
          decision TEXT NOT NULL,
          consequences TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS decisions_repository ON decisions (repository_id, archived, id);
      `);
    }

    if (version < 27) {
      // Releases cut from merged jobs, and which jobs each one included (a job is released once).
      db.exec(`
        CREATE TABLE IF NOT EXISTS releases (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repository_id TEXT NOT NULL REFERENCES repositories(id),
          version TEXT NOT NULL,
          notes TEXT NOT NULL,
          url TEXT,
          created_at INTEGER NOT NULL,
          UNIQUE (repository_id, version)
        );
        CREATE TABLE IF NOT EXISTS release_jobs (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          release_id INTEGER NOT NULL REFERENCES releases(id)
        );
      `);
    }

    if (version < 28) {
      // The model and effort a job or goal asked for (null: the agent's default), and the models agents report.
      for (const table of ["jobs", "goals"]) {
        const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()
          .map((row) => z.object({ name: z.string() }).parse(row).name);

        for (const column of ["model", "effort"]) {
          if (!columns.includes(column)) {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
          }
        }
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_models (
          provider TEXT PRIMARY KEY,
          models TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    }

    if (version < 29
        && !db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'closed'").get()) {
      // The pull request was closed on its host without being merged.
      db.exec("ALTER TABLE job_deliveries ADD COLUMN closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1))");
    }

    if (version < 30) {
      // Finished jobs and goals a person has put away. They are only hidden from lists.
      for (const table of ["jobs", "goals"]) {
        if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'archived'`).get()) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))`);
        }
      }
    }

    if (version < 31) {
      // Whether the host says a pull request conflicts, and the jobs a person has asked to have that fixed for.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'conflicting'").get()) {
        db.exec("ALTER TABLE job_deliveries ADD COLUMN conflicting INTEGER NOT NULL DEFAULT 0 CHECK (conflicting IN (0, 1))");
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS conflict_fixes (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          branch TEXT NOT NULL,
          pull_request_url TEXT NOT NULL,
          pull_request_number INTEGER NOT NULL
        );
      `);
    }

    if (version < 32
        && !db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'removed'").get()) {
      // A removed repository keeps its row, so the history of its jobs and releases still makes sense.
      db.exec("ALTER TABLE repositories ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))");
    }

    if (version < 33) {
      // The model and effort used when a job does not name its own.
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_defaults (
          provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex', 'copilot')),
          model TEXT,
          effort TEXT
        );
      `);
    }

    if (version < 34) {
      // The GitHub token from signing in joins the others. A CHECK cannot be altered, so the table is rebuilt.
      db.exec(`
        CREATE TABLE stored_tokens_next (
          name TEXT PRIMARY KEY
            CHECK (name IN ('claude_oauth', 'github_account', 'github_read', 'github_publish', 'bitbucket_publish')),
          sealed TEXT NOT NULL,
          hint TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO stored_tokens_next SELECT name, sealed, hint, updated_at FROM stored_tokens;
        DROP TABLE stored_tokens;
        ALTER TABLE stored_tokens_next RENAME TO stored_tokens;
      `);
    }

    if (version < 35 && !db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'number'").get()) {
      // A short number people can point at. Existing jobs are numbered oldest first.
      db.exec(`
        ALTER TABLE jobs ADD COLUMN number INTEGER;
        WITH ranked AS (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS position FROM jobs)
        UPDATE jobs SET number = ranked.position FROM ranked WHERE jobs.id = ranked.id;
        CREATE UNIQUE INDEX jobs_number_unique ON jobs (number);
        CREATE TRIGGER jobs_number AFTER INSERT ON jobs WHEN NEW.number IS NULL
        BEGIN
          UPDATE jobs SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM jobs) WHERE id = NEW.id;
        END;
      `);
    }

    if (version < 36) {
      // Jobs can be deleted, so the highest number is remembered: a number is never given to a second job.
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_counter (id INTEGER PRIMARY KEY CHECK (id = 1), last INTEGER NOT NULL);
        INSERT OR IGNORE INTO job_counter (id, last) VALUES (1, 0);
        UPDATE job_counter SET last = MAX(last, (SELECT COALESCE(MAX(number), 0) FROM jobs));
        DROP TRIGGER IF EXISTS jobs_number;
        CREATE TRIGGER jobs_number AFTER INSERT ON jobs WHEN NEW.number IS NULL
        BEGIN
          UPDATE job_counter SET last = last + 1;
          UPDATE jobs SET number = (SELECT last FROM job_counter) WHERE id = NEW.id;
        END;
      `);
    }

    if (version < 37) {
      // The GitHub issues a goal plans, and the issues each job covers. A job that closes an issue says so in its
      // pull request; jobs imported earlier each close theirs.
      db.exec(`
        CREATE TABLE IF NOT EXISTS goal_issues (
          goal_id TEXT NOT NULL REFERENCES goals(id),
          number INTEGER NOT NULL,
          title TEXT NOT NULL,
          url TEXT NOT NULL,
          body TEXT NOT NULL,
          PRIMARY KEY (goal_id, number)
        );
        CREATE TABLE IF NOT EXISTS job_issues (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          number INTEGER NOT NULL,
          closes INTEGER NOT NULL CHECK (closes IN (0, 1)),
          PRIMARY KEY (job_id, number)
        );
        INSERT OR IGNORE INTO job_issues (job_id, number, closes)
        SELECT job_id, CAST(external_id AS INTEGER), 1 FROM external_issues
        WHERE provider = 'github' AND CAST(external_id AS INTEGER) > 0;
      `);
    }

    if (version < 38) {
      // What each agent last said about its usage limits, and until when its jobs wait.
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_limits (
          provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex', 'copilot')),
          windows TEXT NOT NULL,
          paused_until INTEGER,
          updated_at INTEGER NOT NULL
        );
      `);
    }

    if (version < 39) {
      // Goals for a project that has no repository yet, and what their planner decided before there was one.
      for (const [table, column, type] of [
        ["goals", "new_project", "INTEGER NOT NULL DEFAULT 0"],
        ["goals", "discussing", "INTEGER NOT NULL DEFAULT 0"],
        ["goal_plans", "decisions", "TEXT"],
      ]) {
        if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
      }
    }

    if (version < 40) {
      // A key for Codex and a token for Copilot join the others. A CHECK cannot be altered, so the table is rebuilt.
      db.exec(`
        CREATE TABLE stored_tokens_next (
          name TEXT PRIMARY KEY CHECK (name IN ('claude_oauth', 'codex_api_key', 'copilot_token', 'github_account',
            'github_read', 'github_publish', 'bitbucket_publish')),
          sealed TEXT NOT NULL,
          hint TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO stored_tokens_next SELECT name, sealed, hint, updated_at FROM stored_tokens;
        DROP TABLE stored_tokens;
        ALTER TABLE stored_tokens_next RENAME TO stored_tokens;
      `);
    }

    if (version < 41) {
      // A repository can release by itself, after each finished goal and once a week.
      const hasAutoRelease = db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'auto_release'").get();

      if (!hasAutoRelease) {
        db.exec("ALTER TABLE repositories ADD COLUMN auto_release INTEGER NOT NULL DEFAULT 0 CHECK (auto_release IN (0, 1))");
      }
    }

    if (version < 42) {
      // A goal's planner can be a different agent from the one that builds its jobs. Null means the same one.
      for (const column of ["planner_provider", "planner_model", "planner_effort"]) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('goals') WHERE name = ?").get(column)) {
          db.exec(`ALTER TABLE goals ADD COLUMN ${column} TEXT`);
        }
      }
    }

    if (version < 43) {
      // A goal too large for one plan is split into phases: goals of their own, in order, under the goal that was split.
      for (const [column, type] of [["parent_goal_id", "TEXT"], ["phase", "INTEGER"]]) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('goals') WHERE name = ?").get(column)) {
          db.exec(`ALTER TABLE goals ADD COLUMN ${column} ${type}`);
        }
      }

      db.exec("CREATE INDEX IF NOT EXISTS goals_parent ON goals (parent_goal_id, phase)");
    }

    db.exec(`PRAGMA user_version = ${CURRENT_VERSION}`);
    db.exec("COMMIT");
    inTransaction = false;

    return db;
  } catch (error) {
    try {
      if (inTransaction) {
        db.exec("ROLLBACK");
      }
    } finally {
      db.close();
    }

    throw error;
  }
}
