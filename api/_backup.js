const { randomUUID } = require("crypto");
const { LOCK_KEYS, hasDatabase, storageUnavailableError, withTransaction } = require("./_db");
const { normalizeExpenseOrders, writeExpenseOrders } = require("./_expenses");
const { DEFAULT_AVATAR_URL, normalizeFeedingSettings } = require("./_profile");
const { normalizeRecords, writeRecords } = require("./_weights");

const FULL_BACKUP_SCHEMA_VERSION = 4;
const FULL_BACKUP_V5_SCHEMA_VERSION = 5;

function sanitizeStructuredOrderForBackup(order) {
  if (!order || typeof order !== "object") return null;
  return {
    id: String(order.id || randomUUID()),
    source: String(order.source || "manual"),
    merchant: String(order.merchant || ""),
    merchantNormalized: String(order.merchantNormalized || ""),
    orderNumber: order.orderNumber ?? null,
    orderNumberNormalized: order.orderNumberNormalized ?? null,
    orderKey: order.orderKey ?? null,
    orderDate: String(order.orderDate || ""),
    dateBasis: String(order.dateBasis || "manual"),
    currency: String(order.currency || "EUR"),
    subtotalCents: Number(order.subtotalCents || 0),
    discountCents: Number(order.discountCents || 0),
    deliveryCents: Number(order.deliveryCents || 0),
    totalCents: Number(order.totalCents || 0),
    totalWeightGrams: order.totalWeightGrams ?? null,
    paymentStatus: String(order.paymentStatus || "unknown"),
    category: String(order.category || "Мясо"),
    description: String(order.description || ""),
    evidenceType: order.evidenceType ?? null,
    sourceDigest: order.sourceDigest ?? null,
    operationId: order.operationId ?? null,
    revision: Number(order.revision || 1),
    createdAt: order.createdAt || null,
    updatedAt: order.updatedAt || null,
    items: Array.isArray(order.items)
      ? order.items.map((item, idx) => ({
          id: String(item.id || randomUUID()),
          lineIndex: Number.isInteger(item.lineIndex) ? item.lineIndex : idx,
          name: String(item.name || ""),
          quantity: Number(item.quantity || 1),
          weightGrams: item.weightGrams ?? null,
          lineTotalCents: Number(item.lineTotalCents || 0)
        }))
      : []
  };
}

function buildFullBackupPayload({ records = [], profile = {}, expenses = [], structuredOrders }, extra = {}) {
  const hasStructuredOrders = Array.isArray(structuredOrders);
  const payload = {
    ...extra,
    schemaVersion: hasStructuredOrders ? FULL_BACKUP_V5_SCHEMA_VERSION : FULL_BACKUP_SCHEMA_VERSION,
    backupType: "full",
    exportedAt: new Date().toISOString(),
    records: normalizeRecords(records),
    profile: {
      avatarUrl: typeof profile.avatarUrl === "string" ? profile.avatarUrl : DEFAULT_AVATAR_URL,
      feedingSettings: normalizeFeedingSettings(profile.feedingSettings),
      updatedAt: profile.updatedAt || null
    },
    expenses: normalizeExpenseOrders(expenses)
  };
  if (hasStructuredOrders) {
    payload.structuredOrders = structuredOrders.map(sanitizeStructuredOrderForBackup).filter(Boolean);
  }
  return payload;
}

function parseFullBackupPayload(raw) {
  if (!raw || typeof raw !== "object") {
    const error = new Error("Некорректный формат резервной копии");
    error.statusCode = 400;
    throw error;
  }
  if (raw.storageReady === false || raw.restorable === false) {
    const error = new Error("Неполная резервная копия не может быть восстановлена");
    error.statusCode = 400;
    throw error;
  }
  const version = Number(raw.schemaVersion);
  if (version !== FULL_BACKUP_SCHEMA_VERSION && version !== FULL_BACKUP_V5_SCHEMA_VERSION) {
    const error = new Error(`Неподдерживаемая версия резервной копии: ${raw.schemaVersion}`);
    error.statusCode = 400;
    throw error;
  }
  const hasStructured = version === FULL_BACKUP_V5_SCHEMA_VERSION && Array.isArray(raw.structuredOrders);
  return {
    schemaVersion: version,
    records: normalizeRecords(raw.records || []),
    profile: {
      avatarUrl: typeof raw.profile?.avatarUrl === "string" ? raw.profile.avatarUrl : DEFAULT_AVATAR_URL,
      feedingSettings: normalizeFeedingSettings(raw.profile?.feedingSettings),
      updatedAt: raw.profile?.updatedAt || null
    },
    expenses: normalizeExpenseOrders(raw.expenses || []),
    structuredOrders: hasStructured
      ? raw.structuredOrders.map(sanitizeStructuredOrderForBackup).filter(Boolean)
      : [],
    importHistoryRestored: hasStructured
  };
}

async function restoreFullBackupPayload(raw, { actor = "unknown", queryFn = null } = {}) {
  if (!hasDatabase()) throw storageUnavailableError();
  const parsed = parseFullBackupPayload(raw);

  const runRestore = async (txQuery) => {
    const nowIso = new Date().toISOString();
    await txQuery("DELETE FROM porschik_mcp_operations", []);
    const savedRecords = await writeRecords(parsed.records, {
      queryFn: txQuery,
      auditEvent: {
        action: "restore_full_backup",
        actor,
        schemaVersion: parsed.schemaVersion,
        recordCount: parsed.records.length,
        expenseCount: parsed.expenses.length,
        structuredOrderCount: parsed.structuredOrders.length,
        importHistoryRestored: parsed.importHistoryRestored
      }
    });

    await txQuery(
      `INSERT INTO porschik_state (id, profile, updated_at)
       VALUES (1, $1::jsonb, $2)
       ON CONFLICT (id) DO UPDATE SET profile = EXCLUDED.profile, updated_at = EXCLUDED.updated_at`,
      [JSON.stringify({ ...parsed.profile, updatedAt: parsed.profile.updatedAt || nowIso }), nowIso]
    );

    const savedExpenses = await writeExpenseOrders(parsed.expenses, { queryFn: txQuery });

    if (parsed.importHistoryRestored) {
      await txQuery(
        "DELETE FROM porschik_system_flags WHERE key = $1",
        ["import_reconciliation_hold"]
      );
    } else {
      await txQuery(
        `INSERT INTO porschik_system_flags (key, value, updated_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [
          "import_reconciliation_hold",
          JSON.stringify({
            active: true,
            reason: "v4_backup_restore",
            restoredAt: nowIso,
            actor
          }),
          nowIso
        ]
      );
    }

    if (parsed.importHistoryRestored) {
      await txQuery("DELETE FROM porschik_order_items", []);
      await txQuery("DELETE FROM porschik_orders", []);
      for (const order of parsed.structuredOrders) {
        await txQuery(
          `INSERT INTO porschik_orders (
             id, source, merchant, merchant_normalized, order_number, order_number_normalized,
             order_key, order_date, date_basis, currency, payment_status,
             subtotal_cents, discount_cents, delivery_cents, total_cents, total_weight_grams,
             category, description, evidence_type, source_digest, operation_id,
             revision, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11,
             $12, $13, $14, $15, $16,
             $17, $18, $19, $20, $21,
             $22, $23, $24
           )`,
          [
            order.id,
            order.source,
            order.merchant,
            order.merchantNormalized,
            order.orderNumber,
            order.orderNumberNormalized,
            order.orderKey,
            order.orderDate,
            order.dateBasis,
            order.currency,
            order.paymentStatus,
            order.subtotalCents,
            order.discountCents,
            order.deliveryCents,
            order.totalCents,
            order.totalWeightGrams,
            order.category,
            order.description,
            order.evidenceType,
            order.sourceDigest,
            order.operationId,
            order.revision || 1,
            order.createdAt || nowIso,
            order.updatedAt || nowIso
          ]
        );
        for (const item of order.items) {
          await txQuery(
            `INSERT INTO porschik_order_items (
               id, order_id, line_index, name, quantity, weight_grams, line_total_cents
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              item.id,
              order.id,
              item.lineIndex,
              item.name,
              item.quantity,
              item.weightGrams,
              item.lineTotalCents
            ]
          );
        }
      }
    }

    return {
      schemaVersion: parsed.schemaVersion,
      records: savedRecords,
      profile: parsed.profile,
      expenses: savedExpenses,
      structuredOrders: parsed.structuredOrders,
      importHistoryRestored: parsed.importHistoryRestored
    };
  };

  if (queryFn) return runRestore(queryFn);
  return withTransaction(runRestore, { lockKeys: [LOCK_KEYS.diary, LOCK_KEYS.expenses] });
}

module.exports = {
  FULL_BACKUP_SCHEMA_VERSION,
  FULL_BACKUP_V5_SCHEMA_VERSION,
  buildFullBackupPayload,
  parseFullBackupPayload,
  restoreFullBackupPayload
};
