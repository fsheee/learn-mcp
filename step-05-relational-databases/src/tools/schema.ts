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
    type: 'BASE TABLE' | 'VIEW';
    columns: Array<{ name: string; dataType: string; isNullable: boolean; default: string | null }>;
    foreignKeys: Array<{ column: string; referencesTable: string; referencesColumn: string }>;
    indexes: Array<{ name: string; column: string; unique: boolean }>;
  }>;
  tablesList: string[];
}> {
  try {
    // Query information_schema for all tables in public schema
    const tablesResult = await sql`
      SELECT table_name, table_type, table_schema
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
      ORDER BY table_name
    `;

    const tablesList = (tablesResult as NeonRow[]).map((r) => r.table_name as string);

    // Build detailed info for each table
    const tablesDetails: Array<{
      name: string;
      type: 'BASE TABLE' | 'VIEW';
      columns: Array<{ name: string; dataType: string; isNullable: boolean; default: string | null }>;
      foreignKeys: Array<{ column: string; referencesTable: string; referencesColumn: string }>;
      indexes: Array<{ name: string; column: string; unique: boolean }>;
    }> = [];

    for (const tableName of tablesList) {
      // Columns
      const columnsResult = await sql`
        SELECT column_name, data_type, is_nullable, column_default, ordinal_position
        FROM information_schema.columns
        WHERE table_name = ${tableName}
        ORDER BY ordinal_position
      `;

      const columns = (columnsResult as NeonRow[]).map((c) => ({
        name: c.column_name as string,
        dataType: c.data_type as string,
        isNullable: c.is_nullable === 'YES',
        default: c.column_default as string | null,
      }));

      // Foreign keys
      const fksResult = await sql`
        SELECT kcu.column_name, kcu.referenced_table_name, kcu.referenced_column_name
        FROM information_schema.table_constraints AS tc
        JOIN information_schema.key_column_usage AS kcu
          ON tc.constraint_name = kcu.constraint_name
         AND tc.table_schema = kcu.table_schema
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_name = ${tableName}
      `;

      const foreignKeys = (fksResult as NeonRow[]).map((fk) => ({
        column: fk.column_name as string,
        referencesTable: fk.referenced_table_name as string,
        referencesColumn: fk.referenced_column_name as string,
      }));

      // Indexes (only non-system, useful ones)
      const indexesResult = await sql`
        SELECT index_name, column_name, non_unique
        FROM information_schema.statistics
        WHERE table_name = ${tableName}
        ORDER BY index_name, ordinal_position
      `;

      const indexes = (indexesResult as NeonRow[]).map((idx) => ({
        name: idx.index_name as string,
        column: idx.column_name as string,
        unique: idx.non_unique === 'false',
      }));

      tablesDetails.push({
        name: tableName,
        type: 'BASE TABLE', // We only query BASE TABLE above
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
 * Result of list_tables: simple table names list.
 */
export async function listTables(
  sql: NeonQueryFunction<false, false>,
): Promise<{ tables: string[]; success: boolean }> {
  try {
    const tablesResult = await sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
      ORDER BY table_name
    `;

    const tables = (tablesResult as NeonRow[]).map((r) => r.table_name as string);
    return { tables, success: true };
  } catch (error) {
    console.error('list_tables error:', error);
    return { tables: [], success: false };
  }
}