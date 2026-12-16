export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>>;
}
export const WORKSPACE_PLACEHOLDER = '$ws';

export class MissingWorkspaceScopeError extends Error {
  constructor(sql: string) {
    super(
      'A scoped query must filter on the workspace with $ws, for example ' +
        `"WHERE workspace_id = ${WORKSPACE_PLACEHOLDER}". Offending query: ${sql.trim().slice(0, 120)}`,
    );
    this.name = 'MissingWorkspaceScopeError';
  }
}

export class WorkspaceScope {
  constructor(
    private readonly db: Queryable,
    readonly workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new Error('WorkspaceScope needs a workspace id; there is no unscoped repository.');
    }
  }

  private bind(sql: string, params: unknown[]): { text: string; values: unknown[] } {
    if (!sql.includes(WORKSPACE_PLACEHOLDER)) {
      throw new MissingWorkspaceScopeError(sql);
    }
    const values = [...params, this.workspaceId];
    return {
      text: sql.split(WORKSPACE_PLACEHOLDER).join(`$${values.length}`),
      values,
    };
  }

  async select<Row = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<Row[]> {
    const { text, values } = this.bind(sql, params);
    const result = await this.db.query<Row>(text, values);
    return result.rows;
  }

  async one<Row = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<Row | null> {
    const rows = await this.select<Row>(sql, params);
    return rows[0] ?? null;
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    const { text, values } = this.bind(sql, params);
    const result = await this.db.query(text, values);
    return result.rowCount ?? 0;
  }
}
