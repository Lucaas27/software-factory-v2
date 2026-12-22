import { migration as m001 } from "./001-jobs.ts";
import { migration as m002 } from "./002-auth-sessions.ts";
import { migration as m003 } from "./003-job-attempts.ts";
import { migration as m004 } from "./004-workers.ts";
import { migration as m005 } from "./005-auth-configuration.ts";
import { migration as m006 } from "./006-repositories.ts";
import { migration as m007 } from "./007-manual-job-requests.ts";
import { migration as m008 } from "./008-execution-settings.ts";
import { migration as m009 } from "./009-job-change-type.ts";
import { migration as m010 } from "./010-delivery-policy.ts";
import { migration as m011 } from "./011-max-attempts.ts";
import { migration as m012 } from "./012-job-environment.ts";
import { migration as m013 } from "./013-job-notes.ts";
import { migration as m014 } from "./014-job-questions.ts";
import { migration as m015 } from "./015-job-dependencies.ts";
import { migration as m016 } from "./016-held-jobs-and-enabled-repositories.ts";
import { migration as m017 } from "./017-job-proofs.ts";
import { migration as m018 } from "./018-job-usage.ts";
import { migration as m019 } from "./019-stored-tokens.ts";
import { migration as m020 } from "./020-review-notes.ts";
import { migration as m021 } from "./021-repository-checks.ts";
import { migration as m022 } from "./022-audit-log.ts";
import { migration as m023 } from "./023-repository-playbook.ts";
import { migration as m024 } from "./024-goals.ts";
import { migration as m025 } from "./025-goal-messages.ts";
import { migration as m026 } from "./026-decisions.ts";
import { migration as m027 } from "./027-releases.ts";
import { migration as m028 } from "./028-agent-models.ts";
import { migration as m029 } from "./029-closed-pull-requests.ts";
import { migration as m030 } from "./030-archiving.ts";
import { migration as m031 } from "./031-conflicts.ts";
import { migration as m032 } from "./032-removed-repositories.ts";
import { migration as m033 } from "./033-model-defaults.ts";
import { migration as m034 } from "./034-github-account-token.ts";
import { migration as m035 } from "./035-job-numbers.ts";
import { migration as m036 } from "./036-job-counter.ts";
import { migration as m037 } from "./037-goal-issues.ts";
import { migration as m038 } from "./038-agent-limits.ts";
import { migration as m039 } from "./039-new-project-goals.ts";
import { migration as m040 } from "./040-codex-and-copilot-tokens.ts";
import { migration as m041 } from "./041-auto-release.ts";
import { migration as m042 } from "./042-goal-planner-agent.ts";
import { migration as m043 } from "./043-goal-phases.ts";
import { migration as m044 } from "./044-git-identity.ts";
import { migration as m045 } from "./045-repository-secrets.ts";
import { migration as m046 } from "./046-question-secrets.ts";
import { migration as m047 } from "./047-pending-merges.ts";
import { migration as m048 } from "./048-connections.ts";
import { migration as m049 } from "./049-remote-connections.ts";
import { migration as m050 } from "./050-one-kind-of-connection.ts";
import { migration as m051 } from "./051-browser-sign-in.ts";
import { migration as m052 } from "./052-protected-secrets.ts";
import { migration as m053 } from "./053-message-agent.ts";
import { migration as m054 } from "./054-job-next-attempt.ts";
import { migration as m055 } from "./055-approved-merges.ts";
import { migration as m056 } from "./056-github-renewal.ts";
import { migration as m057 } from "./057-notification-outbox.ts";
import { migration as m058 } from "./058-slack-summary.ts";
import { migration as m059 } from "./059-lead-agent.ts";
import { migration as m060 } from "./060-slack-chat.ts";
import { migration as m061 } from "./061-product-goals.ts";
import { migration as m062 } from "./062-slack-keep-messages.ts";
import { migration as m063 } from "./063-lead-runs-per-day.ts";
import { migration as m064 } from "./064-merge-anyway-and-more-time.ts";
import { migration as m065 } from "./065-design-stage.ts";
import { migration as m066 } from "./066-shared-secrets.ts";
import { migration as m067 } from "./067-app-releases.ts";
import { migration as m068 } from "./068-app-production.ts";
import { migration as m069 } from "./069-production-watch.ts";
import { migration as m070 } from "./070-store-launch.ts";
import { migration as m071 } from "./071-store-offer-listing.ts";
import { migration as m072 } from "./072-store-review-started.ts";
import { migration as m073 } from "./073-store-follow-failures.ts";
import { migration as m074 } from "./074-store-fix-goal.ts";
import { migration as m075 } from "./075-store-blocked-notice.ts";
import { migration as m076 } from "./076-factory-processes.ts";
import { migration as m077 } from "./077-drop-read-tokens.ts";
import { migration as m078 } from "./078-phone-app.ts";
import { migration as m079 } from "./079-staging-links.ts";
import { migration as m080 } from "./080-remove-bitbucket.ts";
import type { Migration } from "./migration.ts";

/** Every migration, oldest first. To change the schema, add a file here and list it. */
export const migrations: readonly Migration[] = [
  m001,
  m002,
  m003,
  m004,
  m005,
  m006,
  m007,
  m008,
  m009,
  m010,
  m011,
  m012,
  m013,
  m014,
  m015,
  m016,
  m017,
  m018,
  m019,
  m020,
  m021,
  m022,
  m023,
  m024,
  m025,
  m026,
  m027,
  m028,
  m029,
  m030,
  m031,
  m032,
  m033,
  m034,
  m035,
  m036,
  m037,
  m038,
  m039,
  m040,
  m041,
  m042,
  m043,
  m044,
  m045,
  m046,
  m047,
  m048,
  m049,
  m050,
  m051,
  m052,
  m053,
  m054,
  m055,
  m056,
  m057,
  m058,
  m059,
  m060,
  m061,
  m062,
  m063,
  m064,
  m065,
  m066,
  m067,
  m068,
  m069,
  m070,
  m071,
  m072,
  m073,
  m074,
  m075,
  m076,
  m077,
  m078,
  m079,
  m080,
];

export const currentVersion = migrations.length;
