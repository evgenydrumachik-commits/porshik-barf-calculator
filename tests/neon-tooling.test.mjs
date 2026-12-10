import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createNeonBackup } from "../scripts/backup-neon.mjs";
import { migrateNeonSchema, REQUIRED_TABLES } from "../scripts/migrate-neon-schema.mjs";

const require = createRequire(import.meta.url);
const { parseFullBackupPayload } = require("../api/_backup.js");
const projectRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const schemaSql = await readFile(resolve(projectRoot, "db/schema.sql"), "utf8");

function makeStateRow() {
  return {
    records: [{
      date: "2026-12-01",
      weightKg: 8.25,
      meals: [{ slot: 1, grams: 180 }]
    }],
    profile: {
      avatarUrl: "/assets/porschik.jpg",
      feedingSettings: {
        feedingNorms: [
          { date: "2026-05-01", ratio: 0.08 },
          { date: "2026-10-28", ratio: 0.03 }
        ],
        mealCountChanges: [{ date: "2026-09-30", mealsPerDay: 2 }]
      },
      updatedAt: "2026-12-01T10:00:00.000Z"
    },
    expenses: [{
      id: "legacy-expense-1",
      date: "2026-11-28",
      type: "BARF",
      description: "Legacy food order",
      kilograms: 5,
      pricePerKg: 3.5,
      deliveryCost: 2
    }]
  };
}

function backupOutputPath(label) {
  return resolve(projectRoot, "tests", `.neon-tooling-${process.pid}-${randomUUID()}-${label}.json`);
}

async function verifyBackup(outputPath, summary, expectedStructuredOrders) {
  const contents = await readFile(outputPath);
  const payload = JSON.parse(contents.toString("utf8"));
  const parsed = parseFullBackupPayload(payload);
  const fileStats = await stat(outputPath);

  assert.equal(summary.outputPath, outputPath);
  assert.equal(summary.schemaVersion, 5);
  assert.equal(summary.sha256, createHash("sha256").update(contents).digest("hex"));
  assert.deepEqual(summary.counts, {
    records: 1,
    legacyExpenses: 1,
    structuredOrders: expectedStructuredOrders
  });
  assert.equal(fileStats.mode & 0o777, 0o600);
  assert.equal(payload.storageReady, true);
  assert.equal(payload.schemaVersion, 5);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.expenses.length, 1);
  assert.equal(parsed.structuredOrders.length, expectedStructuredOrders);
}

test("createNeonBackup exports a restorable v5 backup before the structured-order migration", async () => {
  const outputPath = backupOutputPath("pre-migration");
  const queryFn = async (sql) => {
    if (/FROM\s+porschik_state/i.test(sql)) return [makeStateRow()];
    if (/FROM\s+porschik_orders/i.test(sql)) {
      const error = new Error('relation "porschik_orders" does not exist');
      error.code = "42P01";
      throw error;
    }
    if (/FROM\s+information_schema\.tables/i.test(sql)) return [];
    assert.fail("Unexpected query in pre-migration backup test.");
  };

  try {
    const summary = await createNeonBackup({
      queryFn,
      outputPath,
      now: new Date("2026-12-10T12:34:56.000Z")
    });

    await verifyBackup(outputPath, summary, 0);
    const payload = JSON.parse(await readFile(outputPath, "utf8"));
    assert.equal(payload.exportedAt, "2026-12-10T12:34:56.000Z");
  } finally {
    await unlink(outputPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
});

test("createNeonBackup exports structured v5 orders and items after migration", async () => {
  const outputPath = backupOutputPath("post-migration");
  const queryFn = async (sql) => {
    if (/FROM\s+porschik_state/i.test(sql)) return [makeStateRow()];
    if (/FROM\s+porschik_orders/i.test(sql)) {
      return [{
        id: "structured-order-1",
        source: "manual",
        merchant: "BARFEXPRESS",
        merchant_normalized: "BARFEXPRESS",
        order_number: "BX-1201",
        order_number_normalized: "BX-1201",
        order_key: "BARFEXPRESS::BX-1201",
        order_date: "2026-11-29",
        date_basis: "manual",
        currency: "EUR",
        payment_status: "paid",
        subtotal_cents: 2200,
        discount_cents: 0,
        delivery_cents: 0,
        total_cents: 2200,
        total_weight_grams: 5000,
        category: "BARF",
        description: "Structured order",
        evidence_type: "manual",
        source_digest: null,
        operation_id: null,
        revision: 1,
        created_at: "2026-11-29T10:00:00.000Z",
        updated_at: "2026-11-29T10:00:00.000Z",
        item_id: "structured-item-1",
        item_line_index: 0,
        item_name: "Chicken",
        item_quantity: 1,
        item_weight_grams: 5000,
        item_line_total_cents: 2200
      }];
    }
    assert.fail("Unexpected query in post-migration backup test.");
  };

  try {
    const summary = await createNeonBackup({
      queryFn,
      outputPath,
      now: () => new Date("2026-12-10T12:34:56.000Z")
    });

    await verifyBackup(outputPath, summary, 1);
    const payload = JSON.parse(await readFile(outputPath, "utf8"));
    assert.equal(payload.structuredOrders[0].id, "structured-order-1");
    assert.deepEqual(payload.structuredOrders[0].items, [{
      id: "structured-item-1",
      lineIndex: 0,
      name: "Chicken",
      quantity: 1,
      weightGrams: 5000,
      lineTotalCents: 2200
    }]);
  } finally {
    await unlink(outputPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
});

test("createNeonBackup refuses a partial structured-order schema", async () => {
  const outputPath = backupOutputPath("partial-schema");
  const queryFn = async (sql) => {
    if (/FROM\s+porschik_state/i.test(sql)) return [makeStateRow()];
    if (/FROM\s+porschik_orders/i.test(sql)) {
      const error = new Error("undefined table");
      error.code = "42P01";
      throw error;
    }
    if (/FROM\s+information_schema\.tables/i.test(sql)) {
      return [{ table_name: "porschik_orders" }];
    }
    assert.fail("Unexpected query in partial-schema backup test.");
  };

  try {
    await assert.rejects(
      createNeonBackup({ queryFn, outputPath }),
      /refusing to create a potentially lossy backup/
    );
  } finally {
    await unlink(outputPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
});

test("migrateNeonSchema dry-run reports additive DDL counts without querying", async () => {
  const calls = [];
  const result = await migrateNeonSchema({
    queryFn: async (sql) => calls.push(sql),
    schemaSql,
    dryRun: true
  });

  assert.deepEqual(result, {
    dryRun: true,
    statementCount: 15,
    tableStatements: 10,
    indexStatements: 5
  });
  assert.deepEqual(calls, []);
});

test("migrateNeonSchema executes transactionally and verifies all required tables", async () => {
  const calls = [];
  const queryFn = async (sql) => {
    calls.push(sql.trim());
    if (/FROM\s+information_schema\.tables/i.test(sql)) {
      return REQUIRED_TABLES.map((table_name) => ({ table_name }));
    }
    return [];
  };

  const result = await migrateNeonSchema({ queryFn, schemaSql });

  assert.equal(calls[0], "BEGIN");
  assert.equal(calls.at(-1), "COMMIT");
  assert.equal(calls.filter((sql) => /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i.test(sql)).length, 10);
  assert.equal(calls.filter((sql) => /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS/i.test(sql)).length, 5);
  assert.ok(calls.some((sql) => /information_schema\.tables/i.test(sql)));
  assert.equal(result.verifiedTableCount, REQUIRED_TABLES.length);
});

test("migrateNeonSchema rolls back when required-table verification fails", async () => {
  const calls = [];
  const queryFn = async (sql) => {
    calls.push(sql.trim());
    if (/FROM\s+information_schema\.tables/i.test(sql)) {
      return REQUIRED_TABLES
        .filter((table) => table !== "porschik_sessions")
        .map((table_name) => ({ table_name }));
    }
    return [];
  };

  await assert.rejects(
    migrateNeonSchema({ queryFn, schemaSql }),
    /porschik_sessions/
  );
  assert.equal(calls[0], "BEGIN");
  assert.equal(calls.at(-1), "ROLLBACK");
  assert.equal(calls.includes("COMMIT"), false);
});

test("migrateNeonSchema rejects non-additive schema statements before execution", async () => {
  const calls = [];
  await assert.rejects(
    migrateNeonSchema({
      queryFn: async (sql) => calls.push(sql),
      schemaSql: "CREATE TABLE IF NOT EXISTS porschik_state (id integer); DELETE FROM porschik_state;"
    }),
    /only additive CREATE TABLE/
  );
  assert.deepEqual(calls, []);
});
