import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 62,
  name: "slack-keep-messages",
  up(db: DatabaseSync): void {
    // Settled messages used to be replaced by their outcome. Looking at them again puts their text back.
    db.exec("UPDATE slack_messages SET open = 1 WHERE kind IN ('item', 'question', 'brief') AND channel <> 'unsent'");
  },
};
