import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { closePool, hasDatabase, query, withTransaction } = require("../api/_db.js");

export const REQUIRED_TABLES = Object.freeze([
  "porschik_state",
  "porschik_backups",
  "porschik_expense_snapshots",
  "porschik_orders",
  "porschik_order_items",
  "porschik_mcp_operations",
  "porschik_system_flags",
  "porschik_audit",
  "porschik_users",
  "porschik_sessions"
]);

const REQUIRED_TABLES_SQL = `
  SELECT table_name
  FROM information_schema.tables
  WHERE table_schema = current_schema()
    AND table_type = 'BASE TABLE'
    AND table_name IN (${REQUIRED_TABLES.map((table) => `'${table}'`).join(", ")})
`;

function publicError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}

function splitAndValidateSchema(schemaSql) {
  if (typeof schemaSql !== "string" || !schemaSql.trim()) {
    throw publicError("db/schema.sql is empty or unavailable.");
  }

  const statements = schemaSql.split(";").map((statement) => statement.trim()).filter(Boolean);
  const tableStatements = [];
  const indexStatements = [];

  for (const statement of statements) {
    if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/i.test(statement)) {
      tableStatements.push(statement);
    } else if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\b/i.test(statement)) {
      indexStatements.push(statement);
    } else {
      throw publicError(
        "db/schema.sql may contain only additive CREATE TABLE IF NOT EXISTS and CREATE INDEX IF NOT EXISTS statements."
      );
    }
  }

  if (!statements.length) {
    throw publicError("db/schema.sql contains no schema statements.");
  }

  return {
    statements,
    tableStatementCount: tableStatements.length,
    indexStatementCount: indexStatements.length
  };
}

function rowsFrom(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.rows)) return result.rows;
  return [];
}

async function runSchemaMigration(executor, plan) {
  for (const statement of plan.statements) {
    await executor(statement, []);
  }

  const tableRows = rowsFrom(await executor(REQUIRED_TABLES_SQL, []));
  const existingTables = new Set(tableRows.map((row) => String(row.table_name)));
  const missingTables = REQUIRED_TABLES.filter((table) => !existingTables.has(table));
  if (missingTables.length) {
    throw publicError(`Schema verification failed; required tables are missing: ${missingTables.join(", ")}.`);
  }

  return {
    dryRun: false,
    statementCount: plan.statements.length,
    tableStatements: plan.tableStatementCount,
    indexStatements: plan.indexStatementCount,
    verifiedTableCount: REQUIRED_TABLES.length
  };
}

async function runWithQueryTransaction(queryFn, operation) {
  await queryFn("BEGIN", []);
  try {
    const result = await operation(queryFn);
    await queryFn("COMMIT", []);
    return result;
  } catch (error) {
    try {
      await queryFn("ROLLBACK", []);
    } catch {
      // Preserve the migration or verification error.
    }
    throw error;
  }
}

export async function migrateNeonSchema({
  queryFn,
  schemaSql,
  dryRun = false,
  transactionFn
} = {}) {
  const plan = splitAndValidateSchema(schemaSql);
  if (dryRun) {
    return {
      dryRun: true,
      statementCount: plan.statements.length,
      tableStatements: plan.tableStatementCount,
      indexStatements: plan.indexStatementCount
    };
  }

  if (typeof queryFn !== "function") {
    throw publicError("A query function is required to migrate the Neon schema.");
  }

  const execute = (executor) => runSchemaMigration(executor, plan);
  if (transactionFn !== undefined) {
    if (typeof transactionFn !== "function") {
      throw publicError("The migration transaction function is invalid.");
    }
    return transactionFn(execute);
  }
  return runWithQueryTransaction(queryFn, () => execute(queryFn));
}

function parseArgs(args) {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === "--dry-run") return true;
  throw publicError("Usage: node scripts/migrate-neon-schema.mjs [--dry-run]");
}

function safeFailureMessage(error) {
  if (typeof error?.publicMessage === "string") return error.publicMessage;
  if (typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)) {
    return `Neon schema migration failed (${error.code}).`;
  }
  return "Neon schema migration failed.";
}

async function main() {
  const dryRun = parseArgs(process.argv.slice(2));
  try {
    const schemaPath = fileURLToPath(new URL("../db/schema.sql", import.meta.url));
    const schemaSql = await readFile(schemaPath, "utf8");

    if (!dryRun && !hasDatabase()) {
      throw publicError("DATABASE_URL or POSTGRES_URL is required for a Neon schema migration.");
    }

    const result = await migrateNeonSchema({
      queryFn: query,
      schemaSql,
      dryRun,
      transactionFn: dryRun ? undefined : (operation) => withTransaction(operation)
    });
    console.log(JSON.stringify({ ok: true, ...result }));
  } finally {
    if (!dryRun) await closePool();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(safeFailureMessage(error));
    process.exitCode = 1;
  });
}
