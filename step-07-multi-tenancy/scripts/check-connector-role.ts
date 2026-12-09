import { Pool } from "pg";
import dotenv from "dotenv";

dotenv.config({ path: ".dev.vars" });

const connectorRole = "stockroom_step07_connector";
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is not set in .dev.vars");
}

const pool = new Pool({ connectionString: databaseUrl });

try {
  const { rows } = await pool.query<{
    rolbypassrls: boolean;
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    is_neon_superuser: boolean;
  }>(
    `SELECT
       db_role.rolbypassrls,
       db_role.rolsuper,
       db_role.rolcreatedb,
       db_role.rolcreaterole,
       EXISTS (
         SELECT 1
         FROM pg_auth_members membership
         JOIN pg_roles granted_role ON granted_role.oid = membership.roleid
         WHERE membership.member = db_role.oid
           AND granted_role.rolname = 'neon_superuser'
       ) AS is_neon_superuser
     FROM pg_roles db_role
     WHERE db_role.rolname = $1`,
    [connectorRole],
  );

  const role = rows[0];
  if (!role) {
    throw new Error(`Database role ${connectorRole} does not exist`);
  }
  if (
    role.rolbypassrls ||
    role.rolsuper ||
    role.rolcreatedb ||
    role.rolcreaterole ||
    role.is_neon_superuser
  ) {
    throw new Error(`${connectorRole} has privileges beyond its connector role`);
  }

  const protectedRelations = [
    "public.company",
    "public.app_user",
    "public.category",
    "public.customer",
    "public.product",
    'public."order"',
    "public.order_item",
    "staging.flat_sales",
  ];
  const { rows: relationRows } = await pool.query<{
    relation_name: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
    can_truncate: boolean;
  }>(
    `SELECT
       relation.oid::regclass::text AS relation_name,
       relation.relrowsecurity,
       relation.relforcerowsecurity,
       has_table_privilege($1, relation.oid, 'TRUNCATE') AS can_truncate
     FROM pg_class relation
     WHERE relation.oid = ANY($2::regclass[])`,
    [connectorRole, protectedRelations],
  );
  if (
    relationRows.length !== protectedRelations.length ||
    relationRows.some(
      (relation) =>
        !relation.relrowsecurity ||
        !relation.relforcerowsecurity ||
        relation.can_truncate,
    )
  ) {
    throw new Error(`${connectorRole} or a business table does not meet the RLS/truncate rules`);
  }

  const { rows: functionRows } = await pool.query<{
    function_name: string;
    can_execute: boolean;
  }>(
    `SELECT
       proc.oid::regprocedure::text AS function_name,
       has_function_privilege($1, proc.oid, 'EXECUTE') AS can_execute
     FROM pg_proc proc
     JOIN pg_namespace ns ON ns.oid = proc.pronamespace
     WHERE ns.nspname IN ('public', 'staging')
       AND proc.prosecdef`,
    [connectorRole],
  );
  if (functionRows.some((fn) => fn.can_execute)) {
    throw new Error(`${connectorRole} can execute a SECURITY DEFINER function`);
  }

  const { rows: viewRows } = await pool.query<{
    relation_name: string;
    relation_kind: string;
    can_select: boolean;
    security_invoker: boolean;
  }>(
    `SELECT
       relation.oid::regclass::text AS relation_name,
       relation.relkind AS relation_kind,
       has_table_privilege($1, relation.oid, 'SELECT') AS can_select,
       COALESCE('security_invoker=true' = ANY(relation.reloptions), false) AS security_invoker
     FROM pg_class relation
     JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
     WHERE namespace.nspname IN ('public', 'staging')
       AND relation.relkind IN ('v', 'm')
       AND has_table_privilege($1, relation.oid, 'SELECT')`,
    [connectorRole],
  );
  if (
    viewRows.some(
      (view) => view.relation_kind === "m" || !view.security_invoker,
    )
  ) {
    throw new Error(`${connectorRole} can read a materialized or non-security-invoker view`);
  }

  console.log(
    `PASS: ${connectorRole} cannot bypass RLS, truncate business tables, or execute SECURITY DEFINER functions.`,
  );
} finally {
  await pool.end();
}
