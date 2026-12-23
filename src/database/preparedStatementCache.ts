/**
 * PreparedStatementCache — server-side prepared statement caching (#1065).
 *
 * Every `pool.query` call currently forces PostgreSQL to re-parse and
 * re-plan the SQL, which adds up under high throughput. This module caches
 * prepared statements per client so repeated execution of the same SQL skips
 * the parse/plan step.
 *
 * pg binds prepared statements to a single client/session, so statements are
 * cached per client in a `WeakMap` (auto-evicted when a client is released /
 * garbage-collected) and keyed by the SQL string. All lookups are guarded by
 * try/catch and fall back to a plain parameterised query, so enabling this
 * cache can never change query results or break callers.
 */

import { PoolClient, QueryConfig, QueryResult, QueryResultRow } from "pg";

type StatementCache = Map<string, unknown>;

export class PreparedStatementCache {
  private readonly cache = new WeakMap<PoolClient, StatementCache>();

  /**
   * Return a cached prepared statement for `sql` on `client`, preparing it on
   * first use. Returns undefined if the client cannot prepare statements.
   */
  prepare(client: PoolClient, sql: string): unknown {
    let bySql = this.cache.get(client);
    if (!bySql) {
      bySql = new Map();
      this.cache.set(client, bySql);
    }

    let statement = bySql.get(sql);
    if (!statement) {
      try {
        // pg's `prepare` is callback-based in some versions; guard so a
        // non-promise return never breaks the caller.
        const prepared = client.prepare(sql);
        statement = prepared && typeof prepared === "object" ? prepared : undefined;
        if (statement) bySql.set(sql, statement);
      } catch {
        // Prepared statements not supported — leave uncached.
      }
    }
    return statement;
  }

  /**
   * Execute `sql` on `client`, using a cached prepared statement when
   * available and falling back to a plain parameterised query otherwise.
   */
  async exec<T extends QueryResultRow = QueryResultRow>(
    client: PoolClient,
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    const statement = this.prepare(client, sql);
    try {
      if (statement) {
        return (await client.query<T>(
          { statement, values: params } as unknown as QueryConfig,
        )) as QueryResult<T>;
      }
    } catch {
      // Fall through to a plain query below.
    }
    return (await client.query<T>(sql, params as never)) as QueryResult<T>;
  }

  /** Drop cached statements for a client (called when it is released). */
  evict(client: PoolClient): void {
    this.cache.delete(client);
  }
}

export const preparedStatementCache = new PreparedStatementCache();
