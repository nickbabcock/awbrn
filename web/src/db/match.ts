import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const matchEventsTable = sqliteTable("events", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  payload: text("payload", { mode: "json" }).notNull(),
  /**
   * When the event was recorded, to the millisecond. The match's clock is read
   * back from it, and has to read as it did while the match was in memory.
   */
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
});
