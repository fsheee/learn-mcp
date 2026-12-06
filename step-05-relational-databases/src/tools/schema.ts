/**
 * Read-only schema tools for Neon Postgres.
 * Returns table definitions, columns, foreign keys, and indexes.
 * Used in MCP tool schemas via Zod.
 *
 * These tools read the Neon information_schema tables so they are
 * safe to call from any client — they never read business data.
 */

import { z } from 'zod';
import type { NeonQueryFunction } from '@neondatabase/serverless';

export const describeSchemaSchema = z.object({});
export type DescribeSchemaInput = z.infer<typeof describeSchemaSchema>;

export const listTablesSchema = z.object({});
export type ListTablesInput = z.infer<typeof listTablesSchema>;

/**
 * Table metadata from information_schema
 */
export const TableInfo = z.object({
  tableName: z.string(),
  tableType: z.enum(['BASE TABLE', 'VIEW']),
  schemaName: z.string().default('public'),
});

export type TableInfo = z.infer<typeof TableInfo>;

/**
 * Column metadata from information_schema
 */
export const ColumnInfo = z.object({
  columnName: z.string(),
  dataType: z.string(),
  isNullable: z.boolean(),
  columnDefault: z.string().nullable(),
  ordinalPosition: z.number(),
});

export type ColumnInfo = z.infer<typeof ColumnInfo>;

/**
 * Foreign key metadata from information_schema
 */
export const FkInfo = z.object({
  columnName: z.string(),
  referencedTableName: z.string(),
  referencedColumnName: z.string(),
});

export type FkInfo = z.infer<typeof FkInfo>;

/**
 * Index metadata from information_schema
 */
export const IndexInfo = z.object({
  indexName: z.string(),
  columnName: z.string(),
  nonUnique: z.boolean(),
});

export type IndexInfo = z.infer<typeof IndexInfo>;

/**
 * Type for a Neon query result row (object mode, not array mode)
 */
type NeonRow = Record<string, unknown>;

/**
 * Result of describe_schema: all tables with columns, FKs, indexes.
 *
 * Returns empty arrays (never errors) so the MCP handler never crashes.
 * The MCP client can display this to the learner or use it for validation.
 */
export async function describeSchema(
  sql: NeonQueryFunction<false, false>,
  // We don't pass tenant_id here — these are read-only system catalog queries
): Promise<{
  tables: Array<{
    name: string;
    schema: string;
    type: 'BASE TABLE' | 'VIEW';
    columns: Array<{ name: string; dataType: string; isNullable: boolean; default: string | null }>;
    foreignKeys: Array<{ column: string; referencesTable: string; referencesColumn: string }>;
    indexes: Array<{ name: string; column: string; unique: boolean }>;
  }>;
  tablesList: string[];
}> {
  try {
    // Only the two schemas this step owns. Without the filter Postgres also
    // returns the pg_catalog and information_schema system tables.
    const tablesResult = await sql`
      SELECT table_schema, table_name, table_type
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema IN ('public', 'staging')
      ORDER BY table_schema, table_name
    `;

    const tableRows = tablesResult as NeonRow[];
    // Qualified names make the schema visible: "public.customer", "staging.flat_sales".
    const tablesList = tableRows.map((r) => `${r.table_schema as string}.${r.table_name as string}`);

    // Build detailed info for each table
    const tablesDetails: Array<{
      name: string;
      schema: string;
      type: 'BASE TABLE' | 'VIEW';
      columns: Array<{ name: string; dataType: string; isNullable: boolean; default: string | null }>;
      foreignKeys: Array<{ column: string; referencesTable: string; referencesColumn: string }>;
      indexes: Array<{ name: string; column: string; unique: boolean }>;
    }> = [];

    for (const row of tableRows) {
      const schemaName = row.table_schema as string;
      const tableName = row.table_name as string;

      // Columns
      const columnsResult = await sql`
        SELECT column_name, data_type, is_nullable, column_default, ordinal_position
        FROM information_schema.columns
        WHERE table_schema = ${schemaName}
          AND table_name = ${tableName}
        ORDER BY ordinal_position
      `;

      const columns = (columnsResult as NeonRow[]).map((c) => ({
        name: c.column_name as string,
        dataType: c.data_type as string,
        isNullable: c.is_nullable === 'YES',
        default: c.column_default as string | null,
      }));

      // Foreign keys. The referenced side is the constraint's unique
      // constraint (not key_column_usage.referenced_*, which Postgres does
      // not provide), matched by position so composite FKs line up.
      const fksResult = await sql`
        SELECT
          kcu.column_name,
          ccu.table_name AS referenced_table_name,
          ccu.column_name AS referenced_column_name
        FROM information_schema.table_constraints AS tc
        JOIN information_schema.key_column_usage AS kcu
          ON kcu.constraint_name = tc.constraint_name
         AND kcu.constraint_schema = tc.constraint_schema
        JOIN information_schema.referential_constraints AS rc
          ON rc.constraint_name = tc.constraint_name
         AND rc.constraint_schema = tc.constraint_schema
        JOIN information_schema.key_column_usage AS ccu
          ON ccu.constraint_name = rc.unique_constraint_name
         AND ccu.constraint_schema = rc.unique_constraint_schema
         AND ccu.ordinal_position = kcu.position_in_unique_constraint
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_schema = ${schemaName}
          AND tc.table_name = ${tableName}
        ORDER BY kcu.ordinal_position
      `;

      const foreignKeys = (fksResult as NeonRow[]).map((fk) => ({
        column: fk.column_name as string,
        referencesTable: fk.referenced_table_name as string,
        referencesColumn: fk.referenced_column_name as string,
      }));

      // Indexes. information_schema.statistics is a MySQL view, not Postgres,
      // so read pg_index and expand its column list one row per column.
      const indexesResult = await sql`
        SELECT
          idx.relname AS index_name,
          att.attname AS column_name,
          ix.indisunique AS is_unique
        FROM pg_index AS ix
        JOIN pg_class AS tbl ON tbl.oid = ix.indrelid
        JOIN pg_namespace AS ns ON ns.oid = tbl.relnamespace
        JOIN pg_class AS idx ON idx.oid = ix.indexrelid
        JOIN LATERAL unnest(ix.indkey::smallint[]) WITH ORDINALITY AS cols(attnum, ord)
          ON TRUE
        JOIN pg_attribute AS att ON att.attrelid = tbl.oid AND att.attnum = cols.attnum
        WHERE ns.nspname = ${schemaName}
          AND tbl.relname = ${tableName}
        ORDER BY idx.relname, cols.ord
      `;

      const indexes = (indexesResult as NeonRow[]).map((idx) => ({
        name: idx.index_name as string,
        column: idx.column_name as string,
        unique: idx.is_unique === true,
      }));

      tablesDetails.push({
        name: tableName,
        schema: schemaName,
        type: 'BASE TABLE',
        columns,
        foreignKeys,
        indexes,
      });
    }

    return { tables: tablesDetails, tablesList };
  } catch (error) {
    // Never crash the MCP handler; return empty data so client can handle gracefully
    console.error('describe_schema error:', error);
    return { tables: [], tablesList: [] };
  }
}

/**
 * Result of list_tables: schema-qualified table names.
 *
 * Returns empty arrays (never errors) so the MCP handler never crashes.
 */
export async function listTables(
  sql: NeonQueryFunction<false, false>,
): Promise<{ tables: string[]; success: boolean }> {
  try {
    const tablesResult = await sql`
      SELECT table_schema, table_name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema IN ('public', 'staging')
      ORDER BY table_schema, table_name
    `;

    const tables = (tablesResult as NeonRow[]).map(
      (r) => `${r.table_schema as string}.${r.table_name as string}`,
    );
    return { tables, success: true };
  } catch (error) {
    console.error('list_tables error:', error);
    return { tables: [], success: false };
  }
}