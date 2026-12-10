const { normalizeExpenseOrders } = require("./_expenses");
const { DEFAULT_AVATAR_URL, normalizeFeedingSettings } = require("./_profile");
const { normalizeRecords } = require("./_weights");

const FULL_BACKUP_SCHEMA_VERSION = 4;
const FULL_BACKUP_V5_SCHEMA_VERSION = 5;

function sanitizeStructuredOrderForBackup(order) {
  if (!order || typeof order !== "object") return null;
  return {
    id: String(order.id || ""),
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
    createdAt: order.createdAt || null,
    updatedAt: order.updatedAt || null,
    items: Array.isArray(order.items)
      ? order.items.map((item) => ({
          id: String(item.id || ""),
          lineIndex: Number(item.lineIndex || 0),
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

module.exports = {
  FULL_BACKUP_SCHEMA_VERSION,
  FULL_BACKUP_V5_SCHEMA_VERSION,
  buildFullBackupPayload,
  parseFullBackupPayload
};
