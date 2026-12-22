/*
 * D1 and a Durable Object's own SQLite both refuse a statement that binds more
 * than a hundred values, and nothing catches one before it runs with that many.
 * A statement whose size follows the data is written through here.
 */

import { sql, type Column, type SQL } from "drizzle-orm";

/** How many values either database binds into one statement. */
const MAX_BOUND_VALUES = 100;

/**
 * Whether `column` holds one of `ids`, however many there are.
 *
 * The list is bound as one JSON value, where `inArray` binds a value for each.
 */
export function inIdList(column: Column, ids: readonly string[]): SQL {
  return sql`${column} in (select value from json_each(${JSON.stringify(ids)}))`;
}

/**
 * `rows` cut into runs that one insert can each write.
 *
 * An insert binds a value for each column of each row. Put every run's insert
 * in one batch, which D1 runs as one transaction, so no part lands alone.
 */
export function insertRuns<Row extends object>(rows: readonly Row[]): Row[][] {
  const columns = Math.max(1, ...rows.map((row) => Object.keys(row).length));
  const size = Math.floor(MAX_BOUND_VALUES / columns);
  const runs: Row[][] = [];
  for (let start = 0; start < rows.length; start += size) {
    runs.push(rows.slice(start, start + size));
  }
  return runs;
}
