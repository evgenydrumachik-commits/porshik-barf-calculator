const { createHash, randomUUID } = require("crypto");
const { LOCK_KEYS, hasDatabase, query, storageUnavailableError, withTransaction } = require("./_db");
const { normalizeExpenseOrders } = require("./_expenses");

const VALID_DATE_BASES = new Set(["order_date", "invoice_date", "payment_date", "manual"]);
const VALID_PAYMENT_STATUSES = new Set(["paid", "unpaid", "pending", "unknown"]);
const VALID_IMPORT_EVIDENCE_TYPES = new Set(["order_confirmation", "invoice", "payment_confirmation"]);
const NON_EXPENSE_EVIDENCE_TYPES = new Set(["delivery_only", "shipping_update"]);
const REVIEW_EVIDENCE_TYPES = new Set(["cancellation", "refund"]);

function isAutoImportEnabled() {
  const value = String(process.env.BARFEXPRESS_AUTO_IMPORT_ENABLED || "").trim().toLowerCase();
  return value === "1" || value === "true";
}

function isValidIsoDate(value) {
  const date = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function normalizeMerchant(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "");
}

function normalizeOrderNumber(value) {
  const raw = String(value || "").trim().toUpperCase();
  if (!raw) return "";
  return raw.replace(/^#/, "").replace(/[\s]+/g, "");
}

function buildOrderKey(merchant, orderNumber) {
  const merchantNorm = normalizeMerchant(merchant);
  const numberNorm = normalizeOrderNumber(orderNumber);
  if (!merchantNorm || !numberNorm) return null;
  return `${merchantNorm}::${numberNorm}`;
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function daysDifference(dateA, dateB) {
  const a = Date.parse(`${dateA}T00:00:00Z`);
  const b = Date.parse(`${dateB}T00:00:00Z`);
  return Math.round(Math.abs(a - b) / 86_400_000);
}

function canonicalItemsSignature(items) {
  return JSON.stringify(
    items.map((item) => ({
      name: item.name.trim().toLowerCase(),
      quantity: item.quantity,
      weightGrams: item.weightGrams ?? null,
      lineTotalCents: item.lineTotalCents
    }))
  );
}

function validateAndNormalizeOrderInput(input, effectiveSource) {
  const mode = String(input?.mode || "").trim();
  if (mode !== "preview" && mode !== "commit") {
    const error = new Error("mode must be 'preview' or 'commit'");
    error.statusCode = 400;
    throw error;
  }

  const merchant = String(input?.merchant || "").trim().slice(0, 80);
  const merchantNormalized = normalizeMerchant(merchant);
  if (!merchantNormalized) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "missing_merchant",
      message: "Merchant name is required"
    };
  }

  if (effectiveSource === "barfexpress_import" && merchantNormalized !== "BARFEXPRESS") {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "unsupported_merchant",
      message: "Automatic import is restricted to BARFEXPRESS orders"
    };
  }

  const evidenceType = String(input?.evidenceType || (effectiveSource === "manual" ? "manual" : "")).trim().toLowerCase();
  if (effectiveSource === "barfexpress_import") {
    if (NON_EXPENSE_EVIDENCE_TYPES.has(evidenceType)) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "delivery_only_not_expense",
        message: "Delivery or shipping updates do not create an expense"
      };
    }
    if (REVIEW_EVIDENCE_TYPES.has(evidenceType)) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "cancellation_or_refund_needs_review",
        message: "Cancellations and refunds require manual review"
      };
    }
    if (!VALID_IMPORT_EVIDENCE_TYPES.has(evidenceType)) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "unsupported_evidence_type",
        message: "evidenceType must be order_confirmation, invoice, or payment_confirmation"
      };
    }
    const sourceDigest = String(input?.sourceDigest || "").trim();
    if (!sourceDigest || sourceDigest.length > 128) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "missing_source_digest",
        message: "A stable sourceDigest is required for email imports"
      };
    }
  }

  const orderNumber = input?.orderNumber == null ? "" : String(input.orderNumber).trim().slice(0, 80);
  const orderNumberNormalized = normalizeOrderNumber(orderNumber);
  if (effectiveSource === "barfexpress_import" && !orderNumberNormalized) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "missing_order_number",
      message: "BARFEXPRESS imports require a stable order number"
    };
  }

  const orderDate = String(input?.orderDate || input?.date || "").slice(0, 10);
  if (!isValidIsoDate(orderDate)) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "invalid_order_date",
      message: "A valid YYYY-MM-DD orderDate is required"
    };
  }

  const dateBasis = String(input?.dateBasis || (effectiveSource === "manual" ? "manual" : "")).trim();
  if (!VALID_DATE_BASES.has(dateBasis)) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "invalid_date_basis",
      message: "dateBasis must be order_date, invoice_date, payment_date, or manual"
    };
  }

  const currency = String(input?.currency || "EUR").trim().toUpperCase();
  if (currency !== "EUR") {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "unsupported_currency",
      message: "Only EUR orders are supported in v2"
    };
  }

  const paymentStatus = String(input?.paymentStatus || "unknown").trim().toLowerCase();
  if (!VALID_PAYMENT_STATUSES.has(paymentStatus)) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "invalid_payment_status",
      message: "paymentStatus must be paid, unpaid, pending, or unknown"
    };
  }

  if (effectiveSource === "barfexpress_import" && paymentStatus === "paid" && evidenceType !== "payment_confirmation") {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "unconfirmed_payment",
      message: "An imported order cannot be marked paid without payment_confirmation evidence"
    };
  }

  const rawItems = Array.isArray(input?.items) ? input.items : [];
  const isPaymentConfirmationOnly = evidenceType === "payment_confirmation"
    && paymentStatus === "paid"
    && rawItems.length === 0;

  if (isPaymentConfirmationOnly) {
    const totalCents = Number(input?.totalCents);
    if (!orderNumberNormalized) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "missing_order_number_for_payment",
        message: "orderNumber is required for payment_confirmation without items"
      };
    }
    if (!Number.isInteger(totalCents) || totalCents < 0 || totalCents > 10_000_000) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "missing_or_invalid_total",
        message: "totalCents must be a non-negative integer"
      };
    }
    const orderKey = buildOrderKey(merchant, orderNumber);
    const operationId = input?.operationId ? String(input.operationId).trim().slice(0, 128) : null;
    const sourceDigest = input?.sourceDigest ? String(input.sourceDigest).trim().slice(0, 128) : null;
    return {
      ok: true,
      mode,
      normalized: {
        source: effectiveSource,
        paymentConfirmationOnly: true,
        merchant,
        merchantNormalized,
        orderNumber,
        orderNumberNormalized,
        orderKey,
        orderDate,
        dateBasis,
        currency,
        paymentStatus,
        subtotalCents: 0,
        discountCents: 0,
        deliveryCents: 0,
        totalCents,
        totalWeightGrams: null,
        category: String(input?.category || "BARF").trim().slice(0, 40) || "BARF",
        description: String(input?.description || "").trim().slice(0, 120),
        evidenceType,
        sourceDigest,
        operationId,
        items: []
      }
    };
  }

  if (!rawItems.length || rawItems.length > 100) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "missing_items",
      message: "At least one order item is required"
    };
  }

  const items = [];
  let subtotalCents = 0;
  let totalWeightGrams = 0;
  let allItemsHaveWeight = true;

  for (let index = 0; index < rawItems.length; index += 1) {
    const raw = rawItems[index] || {};
    const name = String(raw.name || "").trim().slice(0, 160);
    const quantity = Number(raw.quantity);
    const lineTotalCents = Number(raw.lineTotalCents);
    const hasWeight = raw.weightGrams !== null && raw.weightGrams !== undefined && raw.weightGrams !== "";
    const weightGrams = hasWeight ? Number(raw.weightGrams) : null;

    if (!name || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "invalid_item",
        message: `Item ${index + 1} has invalid name or quantity`
      };
    }
    if (!Number.isInteger(lineTotalCents) || lineTotalCents < 0 || lineTotalCents > 10_000_000) {
      return {
        ok: false,
        status: "needs_review",
        reasonCode: "invalid_item_total",
        message: `Item ${index + 1} must have an integer lineTotalCents >= 0`
      };
    }
    if (hasWeight) {
      if (!Number.isInteger(weightGrams) || weightGrams <= 0 || weightGrams > 500_000) {
        return {
          ok: false,
          status: "needs_review",
          reasonCode: "invalid_item_weight",
          message: `Item ${index + 1} has invalid weightGrams`
        };
      }
      totalWeightGrams += weightGrams;
    } else {
      allItemsHaveWeight = false;
    }

    subtotalCents += lineTotalCents;
    items.push({
      lineIndex: index,
      name,
      quantity,
      weightGrams,
      lineTotalCents
    });
  }

  if (effectiveSource === "barfexpress_import" && !allItemsHaveWeight) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "missing_weight",
      message: "All BARFEXPRESS items must include explicit weightGrams"
    };
  }

  const discountCents = input?.discountCents === undefined || input?.discountCents === null ? 0 : Number(input.discountCents);
  const deliveryCents = input?.deliveryCents === undefined || input?.deliveryCents === null ? 0 : Number(input.deliveryCents);
  const totalCents = Number(input?.totalCents);

  if (!Number.isInteger(discountCents) || discountCents < 0 || discountCents > 10_000_000) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "invalid_discount",
      message: "discountCents must be a non-negative integer"
    };
  }
  if (!Number.isInteger(deliveryCents) || deliveryCents < 0 || deliveryCents > 10_000_000) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "invalid_delivery",
      message: "deliveryCents must be a non-negative integer"
    };
  }
  if (!Number.isInteger(totalCents) || totalCents < 0 || totalCents > 10_000_000) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "missing_or_invalid_total",
      message: "totalCents must be a non-negative integer"
    };
  }

  const computedTotalCents = subtotalCents - discountCents + deliveryCents;
  if (computedTotalCents !== totalCents) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "total_mismatch",
      message: "Sum of item totals minus discount plus delivery does not equal totalCents",
      details: {
        subtotalCents,
        discountCents,
        deliveryCents,
        computedTotalCents,
        declaredTotalCents: totalCents
      }
    };
  }

  const operationId = input?.operationId ? String(input.operationId).trim().slice(0, 128) : null;
  if (!orderNumberNormalized && !operationId) {
    return {
      ok: false,
      status: "needs_review",
      reasonCode: "missing_operation_id",
      message: "operationId is required when orderNumber is not provided"
    };
  }

  const orderKey = buildOrderKey(merchant, orderNumber);
  const category = String(input?.category || "BARF").trim().slice(0, 40) || "BARF";
  const description = String(input?.description || "").trim().slice(0, 120);
  const sourceDigest = input?.sourceDigest ? String(input.sourceDigest).trim().slice(0, 128) : null;

  return {
    ok: true,
    mode,
    normalized: {
      source: effectiveSource,
      merchant,
      merchantNormalized,
      orderNumber: orderNumber || null,
      orderNumberNormalized: orderNumberNormalized || null,
      orderKey,
      orderDate,
      dateBasis,
      currency,
      paymentStatus,
      subtotalCents,
      discountCents,
      deliveryCents,
      totalCents,
      totalWeightGrams: allItemsHaveWeight && totalWeightGrams > 0 ? totalWeightGrams : null,
      category,
      description,
      evidenceType: evidenceType || null,
      sourceDigest,
      operationId,
      items
    }
  };
}

function hydrateStructuredOrders(orderRows, itemRows) {
  const itemsByOrderId = new Map();
  for (const row of Array.isArray(itemRows) ? itemRows : []) {
    const orderId = String(row.order_id);
    if (!itemsByOrderId.has(orderId)) itemsByOrderId.set(orderId, []);
    itemsByOrderId.get(orderId).push({
      id: String(row.id),
      lineIndex: Number(row.line_index),
      name: String(row.name),
      quantity: Number(row.quantity),
      weightGrams: row.weight_grams == null ? null : Number(row.weight_grams),
      lineTotalCents: Number(row.line_total_cents)
    });
  }

  return (Array.isArray(orderRows) ? orderRows : []).map((row) => {
    const id = String(row.id);
    const items = (itemsByOrderId.get(id) || []).sort((a, b) => a.lineIndex - b.lineIndex);
    const orderDate = row.order_date instanceof Date
      ? row.order_date.toISOString().slice(0, 10)
      : String(row.order_date || "").slice(0, 10);
    return {
      id,
      source: String(row.source),
      merchant: String(row.merchant),
      merchantNormalized: String(row.merchant_normalized),
      orderNumber: row.order_number == null ? null : String(row.order_number),
      orderNumberNormalized: row.order_number_normalized == null ? null : String(row.order_number_normalized),
      orderKey: row.order_key == null ? null : String(row.order_key),
      orderDate,
      dateBasis: String(row.date_basis),
      currency: String(row.currency || "EUR"),
      paymentStatus: String(row.payment_status || "unknown"),
      subtotalCents: Number(row.subtotal_cents),
      discountCents: Number(row.discount_cents || 0),
      deliveryCents: Number(row.delivery_cents || 0),
      totalCents: Number(row.total_cents),
      totalWeightGrams: row.total_weight_grams == null ? null : Number(row.total_weight_grams),
      category: String(row.category || "BARF"),
      description: String(row.description || ""),
      evidenceType: row.evidence_type == null ? null : String(row.evidence_type),
      sourceDigest: row.source_digest == null ? null : String(row.source_digest),
      operationId: row.operation_id == null ? null : String(row.operation_id),
      revision: Number(row.revision || 1),
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      items
    };
  }).sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.id.localeCompare(b.id));
}

async function readStructuredOrders(queryFn = query) {
  if (!hasDatabase()) return { storageReady: false, orders: [] };
  let orderRows;
  let itemRows;
  try {
    orderRows = await queryFn(
      `SELECT id, source, merchant, merchant_normalized, order_number, order_number_normalized,
              order_key, order_date, date_basis, currency, payment_status,
              subtotal_cents, discount_cents, delivery_cents, total_cents, total_weight_grams,
              category, description, evidence_type, source_digest, operation_id,
              revision, created_at, updated_at
       FROM porschik_orders
       ORDER BY order_date ASC, id ASC`
    );
    itemRows = await queryFn(
      `SELECT id, order_id, line_index, name, quantity, weight_grams, line_total_cents
       FROM porschik_order_items
       ORDER BY order_id ASC, line_index ASC`
    );
  } catch (error) {
    if (error && (error.code === "42P01" || /does not exist/i.test(String(error.message)))) {
      return { storageReady: true, orders: [] };
    }
    throw error;
  }
  return {
    storageReady: true,
    orders: hydrateStructuredOrders(orderRows, itemRows)
  };
}

function projectLegacyExpenseToUnified(legacy) {
  const kilograms = Number(legacy.kilograms);
  const weightGrams = Number.isFinite(kilograms) && kilograms > 0 ? Math.round(kilograms * 1000) : null;
  const foodCostCents = Math.round(Number(legacy.kilograms || 0) * Number(legacy.pricePerKg || 0) * 100);
  const deliveryCents = Math.round(Number(legacy.deliveryCost || 0) * 100);
  const totalCents = Math.round(Number(legacy.totalCost ?? (legacy.kilograms * legacy.pricePerKg + legacy.deliveryCost)) * 100);
  return {
    id: String(legacy.id),
    source: "legacy_manual",
    merchant: legacy.description || legacy.type || "Manual",
    merchantNormalized: normalizeMerchant(legacy.description || legacy.type || "Manual"),
    orderNumber: null,
    orderKey: null,
    orderDate: String(legacy.date).slice(0, 10),
    dateBasis: "manual",
    currency: "EUR",
    paymentStatus: "unknown",
    subtotalCents: foodCostCents,
    discountCents: 0,
    deliveryCents,
    totalCents,
    totalWeightGrams: weightGrams,
    category: String(legacy.type || "BARF"),
    description: String(legacy.description || ""),
    items: [
      {
        lineIndex: 0,
        name: String(legacy.description || legacy.type || "BARF"),
        quantity: 1,
        weightGrams,
        lineTotalCents: foodCostCents
      }
    ],
    legacy: {
      kilograms: legacy.kilograms,
      pricePerKg: legacy.pricePerKg,
      deliveryCost: legacy.deliveryCost,
      totalCost: legacy.totalCost
    }
  };
}

function projectStructuredOrderToUiRow(order) {
  const kilograms = order.totalWeightGrams ? Math.round((order.totalWeightGrams / 1000) * 100) / 100 : 0;
  const netFoodCents = Math.max(0, order.subtotalCents - order.discountCents);
  const pricePerKg = kilograms > 0 ? Math.round(((netFoodCents / 100) / kilograms) * 100) / 100 : 0;
  const deliveryCost = Math.round(order.deliveryCents) / 100;
  const totalCost = Math.round(order.totalCents) / 100;
  const labelParts = [order.merchant];
  if (order.orderNumber) labelParts.push(`#${order.orderNumber}`);
  if (order.description) labelParts.push(order.description);
  return {
    id: order.id,
    date: order.orderDate,
    type: order.category || "BARF",
    description: labelParts.join(" · ").slice(0, 120),
    kilograms,
    pricePerKg,
    deliveryCost,
    totalCost,
    readOnly: true,
    source: order.source,
    merchant: order.merchant,
    orderNumber: order.orderNumber,
    paymentStatus: order.paymentStatus,
    discountCost: Math.round(order.discountCents) / 100,
    itemCount: order.items.length
  };
}

function explicitOrderNumbers(description) {
  const matches = String(description || "").toUpperCase().match(/#?\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+\b/g) || [];
  return [...new Set(matches.map(normalizeOrderNumber).filter((orderNumber) => /\d/.test(orderNumber)))];
}

function findLegacyManualConflict(normalized, legacyOrders) {
  for (const legacy of legacyOrders) {
    const legacyDesc = String(legacy.description || "").toUpperCase();
    const legacyOrderNumbers = explicitOrderNumbers(legacyDesc);
    const incomingOrderNumber = normalized.orderNumberNormalized;
    if (incomingOrderNumber) {
      if (
        legacyOrderNumbers.includes(incomingOrderNumber)
        || (!legacyOrderNumbers.length && legacyDesc.includes(incomingOrderNumber))
      ) {
        return { legacy, reason: "order_number_in_legacy_description" };
      }
      if (legacyOrderNumbers.some((orderNumber) => orderNumber !== incomingOrderNumber)) {
        continue;
      }
    }
    const dayDiff = daysDifference(normalized.orderDate, legacy.date);
    if (!Number.isFinite(dayDiff)) continue;
    const legacyTotalCents = Math.round(Number(legacy.totalCost || 0) * 100);
    const legacyWeightGrams = Math.round(Number(legacy.kilograms || 0) * 1000);
    const sameAmount = Math.abs(legacyTotalCents - normalized.totalCents) <= 1;
    const sameWeight = normalized.totalWeightGrams != null
      && Math.abs(legacyWeightGrams - normalized.totalWeightGrams) <= 50;
    const sameMerchantHint = legacyDesc.includes(normalized.merchantNormalized)
      || (normalized.merchantNormalized === "BARFEXPRESS" && legacyDesc.includes("BARF"));
    if (sameAmount && (sameWeight || sameMerchantHint)) {
      return {
        legacy,
        reason: dayDiff > 3 ? "ambiguous_legacy_manual_match" : "similar_legacy_manual_order"
      };
    }
  }
  return null;
}

function ordersMatchPayload(existing, incoming) {
  return existing.currency === incoming.currency
    && existing.subtotalCents === incoming.subtotalCents
    && existing.discountCents === incoming.discountCents
    && existing.deliveryCents === incoming.deliveryCents
    && existing.totalCents === incoming.totalCents
    && (existing.totalWeightGrams ?? null) === (incoming.totalWeightGrams ?? null)
    && canonicalItemsSignature(existing.items) === canonicalItemsSignature(incoming.items);
}

async function readAllOrdersForDeduplication(queryFn) {
  const [stateRows, structured] = await Promise.all([
    queryFn("SELECT expenses FROM porschik_state WHERE id = 1"),
    readStructuredOrders(queryFn)
  ]);
  const legacyOrders = normalizeExpenseOrders(stateRows[0]?.expenses || []);
  return { legacyOrders, structuredOrders: structured.orders };
}

async function readImportReconciliationHold(queryFn) {
  try {
    const rows = await queryFn(
      "SELECT value FROM porschik_system_flags WHERE key = $1",
      ["import_reconciliation_hold"]
    );
    let value = rows[0]?.value;
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return false;
      }
    }
    return value?.active === true;
  } catch (error) {
    if (error?.code === "42P01") return false;
    throw error;
  }
}

function findStructuredConflictForLegacy(legacyOrder, structuredOrders) {
  const legacyDesc = String(legacyOrder?.description || "").toUpperCase();
  const legacyOrderNumbers = explicitOrderNumbers(legacyDesc);
  const legacyDate = String(legacyOrder?.date || "").slice(0, 10);
  const legacyTotalCents = Math.round(Number(legacyOrder?.totalCost || 0) * 100);
  const legacyWeightGrams = Math.round(Number(legacyOrder?.kilograms || 0) * 1000);

  for (const order of Array.isArray(structuredOrders) ? structuredOrders : []) {
    const structuredOrderNumber = order.orderNumberNormalized || normalizeOrderNumber(order.orderNumber);
    if (structuredOrderNumber) {
      if (
        legacyOrderNumbers.includes(structuredOrderNumber)
        || (!legacyOrderNumbers.length && legacyDesc.includes(structuredOrderNumber))
      ) {
        return { order, reason: "order_number_matches_structured_order" };
      }
      if (legacyOrderNumbers.some((orderNumber) => orderNumber !== structuredOrderNumber)) {
        continue;
      }
    }
    const dayDiff = daysDifference(order.orderDate, legacyDate);
    if (!Number.isFinite(dayDiff)) continue;
    const sameAmount = Math.abs(Number(order.totalCents || 0) - legacyTotalCents) <= 1;
    const sameWeight = order.totalWeightGrams != null
      && Math.abs(legacyWeightGrams - order.totalWeightGrams) <= 50;
    const sameMerchantHint = legacyDesc.includes(order.merchantNormalized)
      || (order.merchantNormalized === "BARFEXPRESS" && legacyDesc.includes("BARF"));
    if (sameAmount && (sameWeight || sameMerchantHint)) {
      return {
        order,
        reason: dayDiff > 3 ? "ambiguous_legacy_manual_match" : "similar_structured_order_exists"
      };
    }
  }
  return null;
}

function evaluateDeduplication(normalized, { legacyOrders, structuredOrders }) {
  if (normalized.paymentConfirmationOnly) {
    const existingByKey = normalized.orderKey
      ? structuredOrders.find((order) => order.orderKey === normalized.orderKey) || null
      : null;
    if (!existingByKey) {
      return {
        action: "needs_review",
        reasonCode: "order_not_found_for_payment"
      };
    }
    if (existingByKey.currency !== normalized.currency || existingByKey.totalCents !== normalized.totalCents) {
      return {
        action: "needs_review",
        reasonCode: "payment_amount_mismatch",
        existingOrder: existingByKey
      };
    }
    if (existingByKey.paymentStatus === "paid") {
      return {
        action: "unchanged",
        reasonCode: "already_paid",
        existingOrder: existingByKey
      };
    }
    return {
      action: "update_payment_status",
      reasonCode: "payment_confirmed",
      existingOrder: existingByKey
    };
  }

  if (normalized.orderKey) {
    const existingByKey = structuredOrders.find((order) => order.orderKey === normalized.orderKey) || null;
    if (existingByKey) {
      if (!ordersMatchPayload(existingByKey, normalized)) {
        return {
          action: "needs_review",
          reasonCode: "order_data_mismatch",
          existingOrder: existingByKey
        };
      }
      if (existingByKey.paymentStatus !== "paid" && normalized.paymentStatus === "paid") {
        return {
          action: "update_payment_status",
          reasonCode: "payment_confirmed",
          existingOrder: existingByKey
        };
      }
      return {
        action: "unchanged",
        reasonCode: "duplicate_order_key",
        existingOrder: existingByKey
      };
    }
  }

  const legacyConflict = findLegacyManualConflict(normalized, legacyOrders);
  if (legacyConflict) {
    return {
      action: "needs_review",
      reasonCode: "manual_order_conflict",
      matchedLegacyOrderId: legacyConflict.legacy.id,
      conflictDetail: legacyConflict.reason
    };
  }

  const similarWithoutDistinctNumbers = structuredOrders.find((order) => {
    // Two orders with distinct explicit order numbers are separate orders even with the same price.
    if (normalized.orderKey && order.orderKey && normalized.orderKey !== order.orderKey) {
      return false;
    }
    const incomingOrderNumber = normalized.orderNumberNormalized || normalizeOrderNumber(normalized.orderNumber);
    const existingOrderNumber = order.orderNumberNormalized || normalizeOrderNumber(order.orderNumber);
    if (incomingOrderNumber && existingOrderNumber && incomingOrderNumber !== existingOrderNumber) {
      return false;
    }
    if (order.merchantNormalized !== normalized.merchantNormalized) {
      return false;
    }
    if (daysDifference(order.orderDate, normalized.orderDate) > 3) {
      return false;
    }
    if (order.totalCents !== normalized.totalCents) {
      return false;
    }
    if (
      normalized.totalWeightGrams != null
      && order.totalWeightGrams != null
      && Math.abs(order.totalWeightGrams - normalized.totalWeightGrams) > 50
    ) {
      return false;
    }
    return true;
  });
  if (similarWithoutDistinctNumbers) {
    return {
      action: "needs_review",
      reasonCode: "similar_order_exists",
      existingOrder: similarWithoutDistinctNumbers
    };
  }

  return { action: "create", reasonCode: "new_order" };
}

async function recordStructuredOrder(input, { authInfo, autoImportEnabled = isAutoImportEnabled() } = {}) {
  if (!hasDatabase()) {
    return {
      status: "unavailable",
      mode: String(input?.mode || "preview"),
      written: false,
      error: "Database is not configured"
    };
  }

  const scopes = Array.isArray(authInfo?.scopes) ? authInfo.scopes : [];
  const requestedSource = String(input?.source || "").trim();
  const hasManualScope = scopes.includes("orders:write");
  const hasImportScope = scopes.includes("barfexpress:import");

  let effectiveSource;
  if (requestedSource === "barfexpress_import") {
    if (!hasImportScope) {
      const error = new Error("Scope barfexpress:import is required for automatic import");
      error.statusCode = 403;
      error.oauthError = "insufficient_scope";
      error.requiredScopes = ["barfexpress:import"];
      throw error;
    }
    effectiveSource = "barfexpress_import";
  } else if (requestedSource === "manual") {
    if (!hasManualScope) {
      const error = new Error("Scope orders:write is required for manual order creation");
      error.statusCode = 403;
      error.oauthError = "insufficient_scope";
      error.requiredScopes = ["orders:write"];
      throw error;
    }
    effectiveSource = "manual";
  } else if (hasImportScope && !hasManualScope) {
    effectiveSource = "barfexpress_import";
  } else if (hasManualScope) {
    effectiveSource = "manual";
  } else {
    const error = new Error("Scope orders:write or barfexpress:import is required");
    error.statusCode = 403;
    error.oauthError = "insufficient_scope";
    error.requiredScopes = ["orders:write", "barfexpress:import"];
    throw error;
  }

  const validation = validateAndNormalizeOrderInput(input, effectiveSource);
  if (!validation.ok) {
    return {
      mode: String(input?.mode || "preview"),
      source: effectiveSource,
      status: validation.status,
      reasonCode: validation.reasonCode,
      message: validation.message,
      ...(validation.details ? { details: validation.details } : {}),
      orderId: null,
      written: false
    };
  }

  const { mode, normalized } = validation;

  if (mode === "preview") {
    const [history, reconciliationHoldActive] = await Promise.all([
      readAllOrdersForDeduplication(query),
      effectiveSource === "barfexpress_import"
        ? readImportReconciliationHold(query)
        : Promise.resolve(false)
    ]);
    const decision = evaluateDeduplication(normalized, history);
    return {
      mode: "preview",
      source: effectiveSource,
      autoImportEnabled: Boolean(autoImportEnabled),
      ...(effectiveSource === "barfexpress_import" ? { reconciliationHoldActive } : {}),
      status: decision.action === "create"
        ? "preview"
        : (decision.action === "update_payment_status" ? "preview_update_payment_status" : decision.action),
      wouldAction: decision.action,
      reasonCode: decision.reasonCode,
      orderId: decision.existingOrder?.id || null,
      matchedLegacyOrderId: decision.matchedLegacyOrderId || null,
      orderKey: normalized.orderKey,
      totalCents: normalized.totalCents,
      totalWeightGrams: normalized.totalWeightGrams,
      itemCount: normalized.items.length,
      written: false
    };
  }

  const requestDigest = sha256Hex(JSON.stringify({
    source: effectiveSource,
    orderKey: normalized.orderKey,
    orderDate: normalized.orderDate,
    paymentStatus: normalized.paymentStatus,
    totalCents: normalized.totalCents,
    discountCents: normalized.discountCents,
    deliveryCents: normalized.deliveryCents,
    items: normalized.items
  }));

  return withTransaction(async (txQuery) => {
    const nowIso = new Date().toISOString();
    if (
      effectiveSource === "barfexpress_import"
      && await readImportReconciliationHold(txQuery)
    ) {
      const outcome = {
        mode: "commit",
        source: effectiveSource,
        status: "needs_review",
        reasonCode: "import_reconciliation_hold",
        message: "BARFEXPRESS import is held pending reconciliation after v4 backup restore",
        orderId: null,
        orderKey: normalized.orderKey,
        written: false
      };
      await txQuery(
        "INSERT INTO porschik_audit (event) VALUES ($1::jsonb)",
        [JSON.stringify({
          timestamp: nowIso,
          action: "order_record_needs_review",
          source: effectiveSource,
          actor: authInfo?.subject || "unknown",
          orderId: null,
          orderKey: normalized.orderKey,
          sourceDigest: normalized.sourceDigest,
          reasonCode: "import_reconciliation_hold"
        })]
      );
      return outcome;
    }

    if (effectiveSource === "barfexpress_import" && !autoImportEnabled) {
      return {
        mode: "commit",
        source: effectiveSource,
        status: "needs_review",
        reasonCode: "auto_import_disabled",
        message: "Automatic BARFEXPRESS import is disabled by default",
        autoImportEnabled: false,
        orderId: null,
        orderKey: normalized.orderKey,
        written: false
      };
    }

    if (normalized.operationId) {
      const existingOp = await txQuery(
        "SELECT request_digest, result FROM porschik_mcp_operations WHERE operation_id = $1",
        [normalized.operationId]
      );
      if (existingOp[0]) {
        if (existingOp[0].request_digest === requestDigest) {
          return {
            ...existingOp[0].result,
            idempotentReplay: true
          };
        }
        return {
          mode: "commit",
          source: effectiveSource,
          status: "needs_review",
          reasonCode: "operation_id_reused_with_different_payload",
          orderId: null,
          written: false
        };
      }
    }

    const history = await readAllOrdersForDeduplication(txQuery);
    const decision = evaluateDeduplication(normalized, history);

    let outcome;
    if (decision.action === "unchanged") {
      outcome = {
        mode: "commit",
        source: effectiveSource,
        status: "unchanged",
        reasonCode: decision.reasonCode,
        orderId: decision.existingOrder.id,
        orderKey: decision.existingOrder.orderKey,
        totalCents: decision.existingOrder.totalCents,
        itemCount: decision.existingOrder.items.length,
        paymentStatus: decision.existingOrder.paymentStatus,
        written: false
      };
    } else if (decision.action === "needs_review") {
      outcome = {
        mode: "commit",
        source: effectiveSource,
        status: "needs_review",
        reasonCode: decision.reasonCode,
        orderId: decision.existingOrder?.id || null,
        matchedLegacyOrderId: decision.matchedLegacyOrderId || null,
        orderKey: normalized.orderKey,
        written: false
      };
      await txQuery(
        "INSERT INTO porschik_audit (event) VALUES ($1::jsonb)",
        [JSON.stringify({
          timestamp: nowIso,
          action: "order_record_needs_review",
          source: effectiveSource,
          actor: authInfo?.subject || "unknown",
          orderId: outcome.orderId,
          orderKey: normalized.orderKey,
          sourceDigest: normalized.sourceDigest,
          reasonCode: decision.reasonCode
        })]
      );
    } else if (decision.action === "update_payment_status") {
      const target = decision.existingOrder;
      const nextRevision = Number(target.revision || 1) + 1;
      await txQuery(
        `UPDATE porschik_orders
         SET payment_status = 'paid',
             evidence_type = COALESCE($2, evidence_type),
             source_digest = COALESCE($3, source_digest),
             revision = $4,
             updated_at = $5
         WHERE id = $1`,
        [target.id, normalized.evidenceType, normalized.sourceDigest, nextRevision, nowIso]
      );
      await txQuery(
        "INSERT INTO porschik_audit (event) VALUES ($1::jsonb)",
        [JSON.stringify({
          timestamp: nowIso,
          action: "order_payment_status_updated",
          source: effectiveSource,
          actor: authInfo?.subject || "unknown",
          orderId: target.id,
          orderKey: target.orderKey,
          previousPaymentStatus: target.paymentStatus,
          paymentStatus: "paid",
          sourceDigest: normalized.sourceDigest
        })]
      );
      outcome = {
        mode: "commit",
        source: effectiveSource,
        status: "updated_payment_status",
        reasonCode: "payment_confirmed",
        orderId: target.id,
        orderKey: target.orderKey,
        totalCents: target.totalCents,
        itemCount: target.items.length,
        paymentStatus: "paid",
        revision: nextRevision,
        written: true
      };
    } else {
      const orderId = randomUUID();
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
           1, $22, $22
         )`,
        [
          orderId,
          effectiveSource,
          normalized.merchant,
          normalized.merchantNormalized,
          normalized.orderNumber,
          normalized.orderNumberNormalized,
          normalized.orderKey,
          normalized.orderDate,
          normalized.dateBasis,
          normalized.currency,
          normalized.paymentStatus,
          normalized.subtotalCents,
          normalized.discountCents,
          normalized.deliveryCents,
          normalized.totalCents,
          normalized.totalWeightGrams,
          normalized.category,
          normalized.description,
          normalized.evidenceType,
          normalized.sourceDigest,
          normalized.operationId,
          nowIso
        ]
      );
      for (const item of normalized.items) {
        await txQuery(
          `INSERT INTO porschik_order_items (
             id, order_id, line_index, name, quantity, weight_grams, line_total_cents
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            randomUUID(),
            orderId,
            item.lineIndex,
            item.name,
            item.quantity,
            item.weightGrams,
            item.lineTotalCents
          ]
        );
      }
      await txQuery(
        "INSERT INTO porschik_audit (event) VALUES ($1::jsonb)",
        [JSON.stringify({
          timestamp: nowIso,
          action: "order_created",
          source: effectiveSource,
          actor: authInfo?.subject || "unknown",
          orderId,
          orderKey: normalized.orderKey,
          totalCents: normalized.totalCents,
          itemCount: normalized.items.length,
          paymentStatus: normalized.paymentStatus,
          sourceDigest: normalized.sourceDigest
        })]
      );
      outcome = {
        mode: "commit",
        source: effectiveSource,
        status: "created",
        reasonCode: "created",
        orderId,
        orderKey: normalized.orderKey,
        totalCents: normalized.totalCents,
        totalWeightGrams: normalized.totalWeightGrams,
        itemCount: normalized.items.length,
        paymentStatus: normalized.paymentStatus,
        revision: 1,
        written: true
      };
    }

    if (normalized.operationId) {
      await txQuery(
        `INSERT INTO porschik_mcp_operations (operation_id, operation_type, target_key, request_digest, result, created_at)
         VALUES ($1, 'order_record', $2, $3, $4::jsonb, $5)`,
        [
          normalized.operationId,
          normalized.orderKey || normalized.orderDate,
          requestDigest,
          JSON.stringify(outcome),
          nowIso
        ]
      );
    }

    return outcome;
  }, { lockKey: LOCK_KEYS.expenses });
}

module.exports = {
  buildOrderKey,
  findStructuredConflictForLegacy,
  hydrateStructuredOrders,
  isAutoImportEnabled,
  normalizeMerchant,
  normalizeOrderNumber,
  projectLegacyExpenseToUnified,
  projectStructuredOrderToUiRow,
  readStructuredOrders,
  recordStructuredOrder,
  validateAndNormalizeOrderInput
};
