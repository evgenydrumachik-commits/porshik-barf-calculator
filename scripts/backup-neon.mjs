import { createHash } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { hasDatabase, query } = require("../api/_db.js");
const { buildFullBackupPayload } = require("../api/_backup.js");

const STATE_SQL = `
  SELECT records, profile, expenses
  FROM porschik_state
  WHERE id = 1
`;

const STRUCTURED_ORDERS_SQL = `
  SELECT
    o.id,
    o.source,
    o.merchant,
    o.merchant_normalized,
    o.order_number,
    o.order_number_normalized,
    o.order_key,
    o.order_date,
    o.date_basis,
    o.currency,
    o.payment_status,
    o.subtotal_cents,
    o.discount_cents,
    o.delivery_cents,
    o.total_cents,
    o.total_weight_grams,
    o.category,
    o.description,
    o.evidence_type,
    o.source_digest,
    o.operation_id,
    o.revision,
    o.created_at,
    o.updated_at,
    i.id AS item_id,
    i.line_index AS item_line_index,
    i.name AS item_name,
    i.quantity AS item_quantity,
    i.weight_grams AS item_weight_grams,
    i.line_total_cents AS item_line_total_cents
  FROM porschik_orders AS o
  LEFT JOIN porschik_order_items AS i ON i.order_id = o.id
  ORDER BY o.order_date, o.id, i.line_index
`;

const ORDER_TABLES_SQL = `
  SELECT table_name
  FROM information_schema.tables
  WHERE table_schema = ANY(current_schemas(false))
    AND table_name IN ('porschik_orders', 'porschik_order_items')
`;

function publicError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}

function rowsFrom(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.rows)) return result.rows;
  throw publicError("Neon returned an invalid query result.");
}

function decodeJsonField(value, fieldName, fallback, isValid) {
  if (value === undefined) return fallback;

  let decoded = value;
  if (typeof decoded === "string") {
    try {
      decoded = JSON.parse(decoded);
    } catch {
      throw publicError(`The stored ${fieldName} value is not valid JSON.`);
    }
  }

  if (!isValid(decoded)) {
    throw publicError(`The stored ${fieldName} value has an invalid shape.`);
  }
  return decoded;
}

function groupStructuredOrders(rows) {
  const ordersById = new Map();

  for (const row of rows) {
    if (row.id == null) {
      throw publicError("A structured order row is missing its ID.");
    }

    let order = ordersById.get(row.id);
    if (!order) {
      order = {
        id: row.id,
        source: row.source,
        merchant: row.merchant,
        merchantNormalized: row.merchant_normalized,
        orderNumber: row.order_number,
        orderNumberNormalized: row.order_number_normalized,
        orderKey: row.order_key,
        orderDate: row.order_date instanceof Date
          ? row.order_date.toISOString().slice(0, 10)
          : row.order_date,
        dateBasis: row.date_basis,
        currency: row.currency,
        paymentStatus: row.payment_status,
        subtotalCents: row.subtotal_cents,
        discountCents: row.discount_cents,
        deliveryCents: row.delivery_cents,
        totalCents: row.total_cents,
        totalWeightGrams: row.total_weight_grams,
        category: row.category,
        description: row.description,
        evidenceType: row.evidence_type,
        sourceDigest: row.source_digest,
        operationId: row.operation_id,
        revision: row.revision,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        items: []
      };
      ordersById.set(row.id, order);
    }

    if (row.item_id != null) {
      order.items.push({
        id: row.item_id,
        lineIndex: row.item_line_index,
        name: row.item_name,
        quantity: row.item_quantity,
        weightGrams: row.item_weight_grams,
        lineTotalCents: row.item_line_total_cents
      });
    }
  }

  return [...ordersById.values()];
}

async function readStructuredOrders(queryFn) {
  try {
    return groupStructuredOrders(rowsFrom(await queryFn(STRUCTURED_ORDERS_SQL, [])));
  } catch (error) {
    if (error?.code !== "42P01") throw error;

    const tableRows = rowsFrom(await queryFn(ORDER_TABLES_SQL, []));
    const existingTables = new Set(tableRows.map((row) => String(row.table_name)));
    if (!existingTables.has("porschik_orders") && !existingTables.has("porschik_order_items")) {
      return [];
    }

    throw publicError(
      "Structured order storage is incomplete; refusing to create a potentially lossy backup."
    );
  }
}

function normalizeNow(now) {
  const value = typeof now === "function" ? now() : (now ?? new Date());
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw publicError("The backup timestamp is invalid.");
  }
  return date;
}

function defaultOutputPath(now) {
  const iso = now.toISOString();
  const timestamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return `/tmp/porschik-neon-backup-${timestamp}.json`;
}

function resolveOutputPath(outputPath) {
  if (typeof outputPath !== "string" || !outputPath.trim()) {
    throw publicError("An output path is required.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(outputPath)) {
    throw publicError("The output path must be a local filesystem path.");
  }
  return resolve(outputPath);
}

export async function createNeonBackup({ queryFn, outputPath, now } = {}) {
  if (typeof queryFn !== "function") {
    throw publicError("A query function is required to create a Neon backup.");
  }

  const resolvedOutputPath = resolveOutputPath(outputPath);
  const exportedAt = normalizeNow(now);
  const stateRows = rowsFrom(await queryFn(STATE_SQL, []));
  const state = stateRows[0] || {};
  const records = decodeJsonField(state.records, "records", [], Array.isArray);
  const profile = decodeJsonField(
    state.profile,
    "profile",
    {},
    (value) => value !== null && typeof value === "object" && !Array.isArray(value)
  );
  const expenses = decodeJsonField(state.expenses, "expenses", [], Array.isArray);
  const structuredOrders = await readStructuredOrders(queryFn);

  const payload = buildFullBackupPayload(
    { records, profile, expenses, structuredOrders },
    { exportType: "manual", storageReady: true }
  );
  payload.exportedAt = exportedAt.toISOString();

  const contents = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await writeFile(resolvedOutputPath, contents, { mode: 0o600 });
  await chmod(resolvedOutputPath, 0o600);

  return {
    outputPath: resolvedOutputPath,
    schemaVersion: payload.schemaVersion,
    counts: {
      records: payload.records.length,
      legacyExpenses: payload.expenses.length,
      structuredOrders: payload.structuredOrders.length
    },
    sha256: createHash("sha256").update(contents).digest("hex")
  };
}

function parseArgs(args) {
  let outputPath;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--out" || outputPath !== undefined || !args[index + 1] || args[index + 1].startsWith("--")) {
      throw publicError("Usage: node scripts/backup-neon.mjs [--out <path>]");
    }
    outputPath = args[index + 1];
    index += 1;
  }
  return outputPath;
}

function safeFailureMessage(error) {
  if (typeof error?.publicMessage === "string") return error.publicMessage;
  if (typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)) {
    return `Neon backup failed (${error.code}).`;
  }
  return "Neon backup failed.";
}

async function main() {
  const requestedOutputPath = parseArgs(process.argv.slice(2));
  if (!hasDatabase()) {
    throw publicError("DATABASE_URL or POSTGRES_URL is required for a Neon backup.");
  }

  const now = new Date();
  const summary = await createNeonBackup({
    queryFn: query,
    outputPath: requestedOutputPath ?? defaultOutputPath(now),
    now
  });
  console.log(JSON.stringify({ ok: true, ...summary }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(safeFailureMessage(error));
    process.exitCode = 1;
  });
}
