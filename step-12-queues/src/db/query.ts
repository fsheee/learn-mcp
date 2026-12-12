export type QueryRow = Record<string, unknown>;

export type QueryExecutor = (
  query: string,
  params?: unknown[],
) => Promise<QueryRow[]>;

export type TransactionQueryResult = {
  rows: QueryRow[];
  rowCount: number | null;
};

export interface TransactionClient {
  query(
    query: string,
    params?: unknown[],
  ): Promise<TransactionQueryResult>;
}

export type TransactionRunner = <T>(
  callback: (client: TransactionClient) => Promise<T>,
) => Promise<T>;

export function asQueryExecutor(
  client: TransactionClient,
): QueryExecutor {
  return async (query, params) => (await client.query(query, params)).rows;
}
