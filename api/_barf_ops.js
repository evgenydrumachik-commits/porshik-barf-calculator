const { createHash, randomUUID } = require("crypto");
const { LOCK_KEYS, hasDatabase, query, withTransaction } = require("./_db");
const { normalizeExpenseOrders } = require("./_expenses");
const { DEFAULT_AVATAR_URL, RECOMMENDED_FEEDING_SETTINGS, normalizeFeedingSettings } = require("./_profile");
const { normalizeMeals, normalizeRecord, normalizeRecords } = require("./_weights");
const {
  isAutoImportEnabled,
  normalizeOrderNumber,
  projectLegacyExpenseToUnified,
  readStructuredOrders,
  recordStructuredOrder
} = require("./_orders");

const TIMEZONE = "Europe/Berlin";
const MAX_SUMMARY_DAYS = 366;
const DEFAULT_READ_LIMIT = 50;
const MAX_READ_LIMIT = 100;

let domainPromise = null;
function loadDomain() {
  if (!domainPromise) {
    domainPromise = import("../assets/domain.mjs");
  }
  return domainPromise;
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function isValidIsoDate(value) {
  const date = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function computeDiaryRecordRevision(record) {
  if (!record) return "none";
  const canonical = {
    date: record.date,
    weightKg: record.weightKg ?? null,
    meals: (record.meals || []).map((meal) => ({
      slot: Number(meal.slot),
      grams: meal.skipped ? null : Number(meal.grams),
      skipped: Boolean(meal.skipped)
    })),
    comment: String(record.comment || "")
  };
  return `rev_${sha256Hex(JSON.stringify(canonical)).slice(0, 16)}`;
}

function normalizeExpectedRevision(value) {
  if (value === null || value === undefined || value === "" || value === "none" || value === "absent") {
    return "none";
  }
  const text = String(value).trim();
  if (!/^rev_[0-9a-f]{16}$/.test(text)) {
    throw badRequest("expectedRevision must be 'none' or a valid revision key (rev_<16hex>)");
  }
  return text;
}

async function readActualState(queryFn = query) {
  const rows = await queryFn("SELECT records, profile, expenses, updated_at FROM porschik_state WHERE id = 1");
  const row = rows[0] || null;
  const records = row && Array.isArray(row.records) ? normalizeRecords(row.records) : [];
  const rawProfile = row?.profile && typeof row.profile === "object" ? row.profile : {};
  let feedingSettings;
  try {
    feedingSettings = normalizeFeedingSettings(rawProfile.feedingSettings);
  } catch {
    feedingSettings = { ...RECOMMENDED_FEEDING_SETTINGS };
  }
  const profile = {
    avatarUrl: typeof rawProfile.avatarUrl === "string" ? rawProfile.avatarUrl : DEFAULT_AVATAR_URL,
    feedingSettings,
    updatedAt: rawProfile.updatedAt || null
  };
  const legacyExpenses = row && Array.isArray(row.expenses) ? normalizeExpenseOrders(row.expenses) : [];
  return {
    rowExists: Boolean(row),
    records,
    profile,
    legacyExpenses,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

function buildActiveDogProfile(domain, profile) {
  return {
    ...domain.DOG_PROFILE,
    ...(profile?.feedingSettings || {})
  };
}

function resolveSummaryDateRange(domain, { from, to, defaultDays, today }) {
  const resolvedTo = to ? String(to).slice(0, 10) : domain.addDays(today, -1);
  const resolvedFrom = from ? String(from).slice(0, 10) : domain.addDays(resolvedTo, -(defaultDays - 1));
  if (!isValidIsoDate(resolvedFrom) || !isValidIsoDate(resolvedTo)) {
    throw badRequest("from and to must be valid YYYY-MM-DD local dates");
  }
  if (resolvedFrom > resolvedTo) {
    throw badRequest("from date must be on or before to date");
  }
  const spanDays = domain.daysBetween(resolvedFrom, resolvedTo) + 1;
  if (spanDays > MAX_SUMMARY_DAYS) {
    throw badRequest(`Date range cannot exceed ${MAX_SUMMARY_DAYS} days`);
  }
  return { from: resolvedFrom, to: resolvedTo, spanDays };
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (typeof parsed?.afterKey === "string" && parsed.afterKey.length > 0) {
      return { afterKey: parsed.afterKey, direction: parsed.direction === "desc" ? "desc" : "asc" };
    }
    throw new Error("invalid");
  } catch {
    throw badRequest("Invalid pagination cursor");
  }
}

async function getFeedingSummary(args = {}, { now = new Date() } = {}) {
  if (!hasDatabase()) {
    return {
      status: "unavailable",
      timezone: TIMEZONE,
      error: "Database is not configured"
    };
  }

  const domain = await loadDomain();
  const today = domain.todayInTimezone(TIMEZONE, now);
  const includeToday = Boolean(args?.includeToday);
  const { from, to, spanDays } = resolveSummaryDateRange(domain, {
    from: args?.from,
    to: args?.to,
    defaultDays: 7,
    today
  });

  const state = await readActualState(query);
  const dogProfile = buildActiveDogProfile(domain, state.profile);
  const byDate = new Map(state.records.map((record) => [record.date, record]));

  const buildDayRow = (date) => {
    const record = byDate.get(date) || null;
    const latestWeight = domain.latestWeightRecord(state.records, date);
    const plan = domain.feedingPlanForDate(date, dogProfile);
    const recommendation = domain.recommendationFor(latestWeight?.weightKg || 0, date, dogProfile);
    const hasMeals = Boolean(record && record.meals.length > 0);
    const recordedGrams = hasMeals ? domain.actualDailyGrams(record) : null;
    const isToday = date === today;
    const isComplete = Boolean(record && !isToday && domain.isDailyIntakeComplete(record, dogProfile));
    const isIncomplete = Boolean(hasMeals && !isComplete);
    const plannedDailyGrams = recommendation.dailyGrams > 0 ? Math.round(recommendation.dailyGrams) : null;
    const deviationPercent = hasMeals && plannedDailyGrams
      ? Math.round(domain.intakeDifferencePercent(recordedGrams, recommendation.dailyGrams) * 10) / 10
      : null;

    return {
      date,
      revision: computeDiaryRecordRevision(record),
      hasRecord: Boolean(record),
      recordedGrams,
      plannedDailyGrams,
      plannedMealsPerDay: plan.mealsPerDay,
      plannedRatioPercent: Math.round(plan.ratio * 10000) / 100,
      phase: plan.phase,
      isComplete,
      isIncomplete,
      isGap: !record,
      weightKg: record?.weightKg ?? null,
      meals: record ? record.meals : [],
      deviationPercent
    };
  };

  const days = [];
  for (let offset = 0; offset < spanDays; offset += 1) {
    const date = domain.addDays(from, offset);
    if (date === today) continue;
    days.push(buildDayRow(date));
  }

  const todayIncludedInRange = from <= today && today <= to;
  const todayRow = (includeToday || todayIncludedInRange)
    ? { ...buildDayRow(today), includedInAverage: false }
    : null;

  const daysWithRecords = days.filter((day) => day.hasRecord).length;
  const daysWithoutRecords = days.length - daysWithRecords;
  const completedDays = days.filter((day) => day.isComplete);
  const incompleteDays = days.filter((day) => day.isIncomplete);

  const averageCompletedDailyGrams = completedDays.length
    ? Math.round(completedDays.reduce((sum, day) => sum + day.recordedGrams, 0) / completedDays.length)
    : null;

  const completedWithTarget = completedDays.filter((day) => day.plannedDailyGrams !== null);
  const averageCompletedTargetGrams = completedWithTarget.length
    ? Math.round(completedWithTarget.reduce((sum, day) => sum + day.plannedDailyGrams, 0) / completedWithTarget.length)
    : null;
  const averageCompletedDeviationPercent = completedWithTarget.length
    ? Math.round(
      (completedWithTarget.reduce((sum, day) => sum + day.deviationPercent, 0) / completedWithTarget.length) * 10
    ) / 10
    : null;

  const periodWeighings = days
    .filter((day) => day.weightKg !== null)
    .map((day) => ({ date: day.date, weightKg: day.weightKg }));

  const allWeighings = state.records
    .filter((record) => record.weightKg !== null)
    .map((record) => ({ date: record.date, weightKg: record.weightKg }));

  const weightChange = periodWeighings.length >= 2
    ? {
      startDate: periodWeighings[0].date,
      startWeightKg: periodWeighings[0].weightKg,
      endDate: periodWeighings.at(-1).date,
      endWeightKg: periodWeighings.at(-1).weightKg,
      deltaKg: Math.round((periodWeighings.at(-1).weightKg - periodWeighings[0].weightKg) * 100) / 100,
      weighingCount: periodWeighings.length
    }
    : null;

  const hasAnyPeriodData = daysWithRecords > 0 || Boolean(todayRow?.hasRecord);
  const latestDiaryRecordDate = state.records.at(-1)?.date || null;
  const latestPeriodRecordDate = days.filter((day) => day.hasRecord).at(-1)?.date || null;

  return {
    status: hasAnyPeriodData ? "ok" : "no_data",
    timezone: TIMEZONE,
    asOf: now.toISOString(),
    period: { from, to, today, daysInClosedPeriod: days.length },
    summary: {
      latestDiaryRecordDate,
      latestPeriodRecordDate,
      daysWithRecords,
      daysWithoutRecords,
      completedDaysCount: completedDays.length,
      incompleteDaysCount: incompleteDays.length,
      averageCompletedDailyGrams,
      averageCompletedTargetGrams,
      averageCompletedDeviationPercent,
      latestWeighing: allWeighings.at(-1) || null,
      weightChange
    },
    days,
    todayRow
  };
}

function summarizeOrdersGroup(orders) {
  let foodCostCents = 0;
  let discountCents = 0;
  let deliveryCents = 0;
  let totalCostCents = 0;
  let confirmedPaidTotalCents = 0;
  let confirmedPaidOrderCount = 0;
  let unconfirmedPaymentTotalCents = 0;
  let unconfirmedPaymentOrderCount = 0;
  let purchasedWeightGrams = 0;
  let ordersWithWeightCount = 0;
  let netFoodCentsWithWeight = 0;
  let totalCentsWithWeight = 0;

  for (const order of orders) {
    foodCostCents += order.subtotalCents;
    discountCents += order.discountCents;
    deliveryCents += order.deliveryCents;
    totalCostCents += order.totalCents;

    if (order.paymentStatus === "paid") {
      confirmedPaidTotalCents += order.totalCents;
      confirmedPaidOrderCount += 1;
    } else {
      unconfirmedPaymentTotalCents += order.totalCents;
      unconfirmedPaymentOrderCount += 1;
    }

    if (Number.isInteger(order.totalWeightGrams) && order.totalWeightGrams > 0) {
      purchasedWeightGrams += order.totalWeightGrams;
      ordersWithWeightCount += 1;
      netFoodCentsWithWeight += Math.max(0, order.subtotalCents - order.discountCents);
      totalCentsWithWeight += order.totalCents;
    }
  }

  const allHaveWeight = orders.length > 0 && ordersWithWeightCount === orders.length;
  const knownWeightKg = purchasedWeightGrams > 0 ? Math.round((purchasedWeightGrams / 1000) * 1000) / 1000 : null;
  const pricePerKgExcludingDeliveryEur = purchasedWeightGrams > 0
    ? Math.round(((netFoodCentsWithWeight / 100) / (purchasedWeightGrams / 1000)) * 100) / 100
    : null;
  const pricePerKgIncludingDeliveryEur = purchasedWeightGrams > 0
    ? Math.round(((totalCentsWithWeight / 100) / (purchasedWeightGrams / 1000)) * 100) / 100
    : null;

  return {
    orderCount: orders.length,
    currency: "EUR",
    purchasedWeightGrams: purchasedWeightGrams > 0 ? purchasedWeightGrams : null,
    purchasedWeightKg: knownWeightKg,
    allOrdersHaveWeight: allHaveWeight,
    foodCostCents,
    discountCents,
    deliveryCents,
    totalCostCents,
    confirmedPaidOrderCount,
    confirmedPaidTotalCents: confirmedPaidOrderCount > 0 ? confirmedPaidTotalCents : null,
    unconfirmedPaymentOrderCount,
    unconfirmedPaymentTotalCents: unconfirmedPaymentOrderCount > 0 ? unconfirmedPaymentTotalCents : null,
    pricePerKgExcludingDeliveryEur,
    pricePerKgIncludingDeliveryEur,
    pricePerKgNotes: {
      excludingDelivery: "Computed as (foodCostCents - discountCents) / purchasedWeightKg; excludes delivery; null when weight is unknown",
      includingDelivery: "Computed as totalCostCents / purchasedWeightKg; includes delivery; null when weight is unknown",
      purchasedWeightIsNotEatenWeight: true
    }
  };
}

async function getExpenseSummary(args = {}, { now = new Date() } = {}) {
  if (!hasDatabase()) {
    return {
      status: "unavailable",
      timezone: TIMEZONE,
      error: "Database is not configured"
    };
  }

  const domain = await loadDomain();
  const today = domain.todayInTimezone(TIMEZONE, now);
  const groupBy = String(args?.groupBy || "month").trim();
  if (groupBy !== "month" && groupBy !== "order") {
    throw badRequest("groupBy must be 'month' or 'order'");
  }
  const { from, to } = resolveSummaryDateRange(domain, {
    from: args?.from,
    to: args?.to,
    defaultDays: 30,
    today
  });

  const [state, structured] = await Promise.all([
    readActualState(query),
    readStructuredOrders(query)
  ]);

  const unified = [
    ...state.legacyExpenses.map(projectLegacyExpenseToUnified),
    ...structured.orders
  ]
    .filter((order) => order.orderDate >= from && order.orderDate <= to)
    .sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.id.localeCompare(b.id));

  if (!unified.length) {
    return {
      status: "no_data",
      timezone: TIMEZONE,
      asOf: now.toISOString(),
      period: { from, to },
      groupBy,
      totals: summarizeOrdersGroup([]),
      groups: []
    };
  }

  let groups;
  if (groupBy === "month") {
    const byMonth = new Map();
    for (const order of unified) {
      const month = order.orderDate.slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month).push(order);
    }
    groups = [...byMonth.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, monthOrders]) => ({
        month,
        ...summarizeOrdersGroup(monthOrders)
      }));
  } else {
    groups = unified.map((order) => ({
      orderId: order.id,
      orderDate: order.orderDate,
      merchant: order.merchant,
      orderNumber: order.orderNumber,
      source: order.source,
      paymentStatus: order.paymentStatus,
      ...summarizeOrdersGroup([order])
    }));
  }

  return {
    status: "ok",
    timezone: TIMEZONE,
    asOf: now.toISOString(),
    period: { from, to },
    groupBy,
    totals: summarizeOrdersGroup(unified),
    groups
  };
}

function sanitizeAuditEventForHistory(row) {
  const event = row?.event && typeof row.event === "object" ? row.event : {};
  return {
    id: String(row.id),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : (event.timestamp || null),
    action: String(event.action || "unknown"),
    source: event.source ? String(event.source) : "app",
    recordType: event.recordType ? String(event.recordType) : null,
    orderId: event.orderId ? String(event.orderId) : null,
    orderKey: event.orderKey ? String(event.orderKey) : null,
    reasonCode: event.reasonCode ? String(event.reasonCode) : null,
    recordCount: Number.isFinite(Number(event.recordCount)) ? Number(event.recordCount) : null
  };
}

async function readBarfData(args = {}, { authInfo, now = new Date() } = {}) {
  if (!hasDatabase()) {
    return {
      status: "unavailable",
      timezone: TIMEZONE,
      error: "Database is not configured"
    };
  }

  const dataset = String(args?.dataset || "").trim();
  const allowedDatasets = new Set(["diary", "profile", "feeding_plan", "expense_orders", "history"]);
  if (!allowedDatasets.has(dataset)) {
    throw badRequest("dataset must be one of: diary, profile, feeding_plan, expense_orders, history");
  }

  const from = args?.from ? String(args.from).slice(0, 10) : null;
  const to = args?.to ? String(args.to).slice(0, 10) : null;
  if (from && !isValidIsoDate(from)) throw badRequest("from must be a valid YYYY-MM-DD date");
  if (to && !isValidIsoDate(to)) throw badRequest("to must be a valid YYYY-MM-DD date");
  if (from && to && from > to) throw badRequest("from must be on or before to");

  const limitRaw = args?.limit === undefined || args?.limit === null ? DEFAULT_READ_LIMIT : Number(args.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_READ_LIMIT) {
    throw badRequest(`limit must be an integer between 1 and ${MAX_READ_LIMIT}`);
  }
  const cursorState = decodeCursor(args?.cursor);
  const asOf = now.toISOString();

  const exactId = args?.id ? String(args.id).trim() : null;
  const exactOrderNumber = args?.orderNumber ? normalizeOrderNumber(args.orderNumber) : null;

  let allItems = [];
  let sortDirection = "asc";
  let keyForItem = (item) => String(item.id || item.date || "");

  if (dataset === "diary") {
    const state = await readActualState(query);
    allItems = state.records
      .filter((record) => (!from || record.date >= from) && (!to || record.date <= to))
      .filter((record) => (!exactId || record.id === exactId || record.date === exactId))
      .map((record) => ({
        ...record,
        revision: computeDiaryRecordRevision(record),
        source: "diary"
      }));
    keyForItem = (item) => String(item.date);
  } else if (dataset === "profile") {
    const domain = await loadDomain();
    const state = await readActualState(query);
    allItems = [{
      birthDate: domain.DOG_PROFILE.birthDate,
      timezone: domain.DOG_PROFILE.timezone,
      avatarUrl: state.profile.avatarUrl,
      updatedAt: state.profile.updatedAt,
      source: "profile"
    }];
    keyForItem = () => "profile";
  } else if (dataset === "feeding_plan") {
    const domain = await loadDomain();
    const state = await readActualState(query);
    const dogProfile = buildActiveDogProfile(domain, state.profile);
    const today = domain.todayInTimezone(TIMEZONE, now);
    allItems = [{
      birthDate: dogProfile.birthDate,
      timezone: dogProfile.timezone,
      adultAgeMonths: dogProfile.adultAgeMonths,
      transitionDays: dogProfile.transitionDays,
      puppyMealsPerDay: dogProfile.puppyMealsPerDay,
      adultMealsPerDay: dogProfile.adultMealsPerDay,
      targetAdultWeightKg: dogProfile.targetAdultWeightKg,
      feedingNorms: dogProfile.feedingNorms,
      mealCountChanges: dogProfile.mealCountChanges,
      currentPlan: domain.feedingPlanForDate(today, dogProfile),
      source: "feeding_plan"
    }];
    keyForItem = () => "feeding_plan";
  } else if (dataset === "expense_orders") {
    const [state, structured] = await Promise.all([
      readActualState(query),
      readStructuredOrders(query)
    ]);
    const structuredOrders = authInfo?.role === "owner"
      ? structured.orders
      : structured.orders.map((order) => {
          const publicOrder = { ...order };
          delete publicOrder.evidenceType;
          delete publicOrder.sourceDigest;
          delete publicOrder.operationId;
          return publicOrder;
        });
    allItems = [
      ...state.legacyExpenses.map(projectLegacyExpenseToUnified),
      ...structuredOrders
    ]
      .filter((order) => (!from || order.orderDate >= from) && (!to || order.orderDate <= to))
      .filter((order) => (!exactId || order.id === exactId))
      .filter((order) => (!exactOrderNumber || normalizeOrderNumber(order.orderNumber || "") === exactOrderNumber))
      .sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.id.localeCompare(b.id));
    keyForItem = (item) => `${item.orderDate}|${item.id}`;
  } else if (dataset === "history") {
    const scopes = Array.isArray(authInfo?.scopes) ? authInfo.scopes : [];
    const snapshotId = args?.snapshotId ? String(args.snapshotId).trim() : null;
    if (snapshotId) {
      const isExpenseSnapshot = snapshotId.startsWith("db:expense_snapshot:");
      const cleanId = snapshotId
        .replace(/^db:backup:/, "")
        .replace(/^db:expense_snapshot:/, "");

      if (!isExpenseSnapshot && scopes.includes("feeding:read")) {
        const rows = await query(
          "SELECT id, created_at, type, records FROM porschik_backups WHERE id = $1",
          [cleanId]
        );
        if (rows[0]) {
          const snapshotRecords = normalizeRecords(rows[0].records || [])
            .filter((record) => (!from || record.date >= from) && (!to || record.date <= to));
          allItems = snapshotRecords.map((record) => ({
            ...record,
            snapshotId: String(rows[0].id),
            snapshotType: String(rows[0].type),
            snapshotCreatedAt: new Date(rows[0].created_at).toISOString(),
            source: "snapshot_read_only"
          }));
          keyForItem = (item) => String(item.date);
        }
      }

      if (!allItems.length && scopes.includes("expenses:read")) {
        const expRows = await query(
          "SELECT id, created_at, orders FROM porschik_expense_snapshots WHERE id = $1",
          [cleanId]
        );
        if (expRows[0]) {
          const snapshotOrders = normalizeExpenseOrders(expRows[0].orders || [])
            .map(projectLegacyExpenseToUnified)
            .filter((order) => (!from || order.orderDate >= from) && (!to || order.orderDate <= to));
          allItems = snapshotOrders.map((order) => ({
            ...order,
            snapshotId: String(expRows[0].id),
            snapshotType: "expense_snapshot",
            snapshotCreatedAt: new Date(expRows[0].created_at).toISOString(),
            source: "expense_snapshot_read_only"
          }));
          keyForItem = (item) => `${item.orderDate}|${item.id}`;
        }
      }

      if (!allItems.length) {
        return {
          status: "no_data",
          dataset,
          timezone: TIMEZONE,
          asOf,
          bounds: { from, to, totalCount: 0, returnedCount: 0 },
          items: [],
          nextCursor: null
        };
      }
    } else {
      sortDirection = "desc";
      const [backupRows, expenseSnapshotRows, auditRows] = await Promise.all([
        scopes.includes("feeding:read")
          ? query("SELECT id, created_at, type FROM porschik_backups ORDER BY created_at DESC, id DESC")
          : Promise.resolve([]),
        scopes.includes("expenses:read")
          ? query("SELECT id, created_at, orders FROM porschik_expense_snapshots ORDER BY created_at DESC, id DESC")
          : Promise.resolve([]),
        query("SELECT id, created_at, event FROM porschik_audit ORDER BY created_at DESC, id DESC")
      ]);
      const backupItems = (Array.isArray(backupRows) ? backupRows : []).map((row) => ({
        entryType: "diary_snapshot",
        id: String(row.id),
        snapshotType: String(row.type),
        createdAt: new Date(row.created_at).toISOString(),
        date: new Date(row.created_at).toISOString().slice(0, 10)
      }));
      const expenseSnapshotItems = (Array.isArray(expenseSnapshotRows) ? expenseSnapshotRows : []).map((row) => ({
        entryType: "expense_snapshot",
        id: String(row.id),
        snapshotType: "expense_snapshot",
        orderCount: Array.isArray(row.orders) ? row.orders.length : 0,
        createdAt: new Date(row.created_at).toISOString(),
        date: new Date(row.created_at).toISOString().slice(0, 10)
      }));
      const auditItems = (Array.isArray(auditRows) ? auditRows : [])
        .map(sanitizeAuditEventForHistory)
        .filter((item) => {
          const isOrderEvent = item.action.startsWith("order_");
          return isOrderEvent ? scopes.includes("expenses:read") : scopes.includes("feeding:read");
        })
        .map((item) => ({
          entryType: "audit_event",
          ...item,
          date: item.createdAt ? item.createdAt.slice(0, 10) : ""
        }));

      keyForItem = (item) => `${item.createdAt || ""}|${item.entryType}|${item.id}`;
      allItems = [...backupItems, ...expenseSnapshotItems, ...auditItems]
        .filter((item) => (!from || (item.date && item.date >= from)) && (!to || (item.date && item.date <= to)))
        .filter((item) => (!exactId || item.id === exactId))
        .sort((a, b) => keyForItem(b).localeCompare(keyForItem(a)));
    }
  }

  const totalCount = allItems.length;
  const filteredAfterCursor = cursorState
    ? allItems.filter((item) => {
      const k = keyForItem(item);
      return sortDirection === "desc"
        ? k.localeCompare(cursorState.afterKey) < 0
        : k.localeCompare(cursorState.afterKey) > 0;
    })
    : allItems;

  const pageItems = filteredAfterCursor.slice(0, limitRaw);
  const hasMore = filteredAfterCursor.length > pageItems.length;
  const nextCursor = hasMore && pageItems.length > 0
    ? encodeCursor({ afterKey: keyForItem(pageItems.at(-1)), direction: sortDirection })
    : null;

  return {
    status: totalCount > 0 ? "ok" : "no_data",
    dataset,
    timezone: TIMEZONE,
    asOf,
    bounds: {
      from,
      to,
      totalCount,
      returnedCount: pageItems.length,
      limit: limitRaw
    },
    items: pageItems,
    nextCursor
  };
}

function applySurgicalDiaryPatch(previous, { date, hasWeight, weightKg, hasMeals, meals }) {
  const existingMeals = Array.isArray(previous?.meals) ? previous.meals : [];
  let mergedMeals = existingMeals;
  if (hasMeals) {
    const normalizedPatchMeals = normalizeMeals(meals);
    const bySlot = new Map(existingMeals.map((meal) => [meal.slot, meal]));
    for (const patchMeal of normalizedPatchMeals) {
      bySlot.set(patchMeal.slot, patchMeal);
    }
    mergedMeals = [...bySlot.values()].sort((a, b) => a.slot - b.slot);
  }

  const candidate = {
    date,
    weightKg: hasWeight ? weightKg : (previous?.weightKg ?? null),
    meals: mergedMeals,
    comment: previous?.comment || ""
  };
  return normalizeRecord(candidate);
}

async function writeDiaryEntry(args = {}, { authInfo } = {}) {
  if (!hasDatabase()) {
    return {
      status: "unavailable",
      mode: String(args?.mode || "preview"),
      timezone: TIMEZONE,
      error: "Database is not configured"
    };
  }

  const mode = String(args?.mode || "").trim();
  if (mode !== "preview" && mode !== "commit") {
    throw badRequest("mode must be 'preview' or 'commit'");
  }

  const date = String(args?.date || "").slice(0, 10);
  if (!isValidIsoDate(date)) {
    throw badRequest("date must be a valid YYYY-MM-DD local date");
  }

  const operationId = String(args?.operationId || "").trim().slice(0, 128);
  if (!operationId) {
    throw badRequest("operationId is required");
  }

  const expectedRevision = normalizeExpectedRevision(args?.expectedRevision);
  const hasWeight = Object.prototype.hasOwnProperty.call(args, "weightKg") && args.weightKg !== undefined;
  const hasMeals = Array.isArray(args?.meals) && args.meals.length > 0;
  if (!hasWeight && !hasMeals) {
    throw badRequest("At least one of weightKg or meals must be provided");
  }

  const patchSpec = {
    date,
    hasWeight,
    weightKg: args.weightKg,
    hasMeals,
    meals: args.meals
  };

  if (mode === "preview") {
    const state = await readActualState(query);
    const previous = state.records.find((record) => record.date === date) || null;
    const currentRevision = computeDiaryRecordRevision(previous);
    const after = applySurgicalDiaryPatch(previous, patchSpec);
    const nextRevision = computeDiaryRecordRevision(after);
    const isConflict = currentRevision !== expectedRevision;
    const isUnchanged = !isConflict && currentRevision === nextRevision;

    return {
      mode: "preview",
      status: isConflict ? "conflict" : (isUnchanged ? "unchanged" : "preview"),
      date,
      timezone: TIMEZONE,
      expectedRevision,
      currentRevision,
      nextRevision,
      before: previous,
      after,
      written: false
    };
  }

  const requestDigest = sha256Hex(JSON.stringify({
    date,
    expectedRevision,
    hasWeight,
    weightKg: hasWeight ? args.weightKg : undefined,
    meals: hasMeals ? normalizeMeals(args.meals) : undefined
  }));

  return withTransaction(async (txQuery) => {
    const existingOp = await txQuery(
      "SELECT request_digest, result FROM porschik_mcp_operations WHERE operation_id = $1",
      [operationId]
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
        status: "conflict",
        reasonCode: "operation_id_reused_with_different_payload",
        date,
        timezone: TIMEZONE,
        written: false
      };
    }

    const state = await readActualState(txQuery);
    const previous = state.records.find((record) => record.date === date) || null;
    const currentRevision = computeDiaryRecordRevision(previous);

    if (currentRevision !== expectedRevision) {
      return {
        mode: "commit",
        status: "conflict",
        reasonCode: "revision_mismatch",
        date,
        timezone: TIMEZONE,
        expectedRevision,
        currentRevision,
        currentRecord: previous,
        written: false
      };
    }

    const after = applySurgicalDiaryPatch(previous, patchSpec);
    const nextRevision = computeDiaryRecordRevision(after);
    const now = new Date();
    const nowIso = now.toISOString();

    let outcome;
    if (previous && nextRevision === currentRevision) {
      outcome = {
        mode: "commit",
        status: "unchanged",
        date,
        timezone: TIMEZONE,
        revision: currentRevision,
        before: previous,
        after: previous,
        written: false
      };
    } else {
      const nextRecords = normalizeRecords([
        ...state.records.filter((record) => record.date !== date),
        after
      ]);

      await txQuery(
        "INSERT INTO porschik_backups (id, created_at, type, records) VALUES ($1, $2, 'snapshot', $3::jsonb)",
        [randomUUID(), nowIso, JSON.stringify(nextRecords)]
      );
      const dayKey = nowIso.slice(0, 10);
      const nextDayIso = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
      const daily = await txQuery(
        "SELECT id FROM porschik_backups WHERE type = 'backup' AND created_at >= $1 AND created_at < $2 LIMIT 1",
        [`${dayKey}T00:00:00.000Z`, `${nextDayIso}T00:00:00.000Z`]
      );
      if (!daily.length) {
        await txQuery(
          "INSERT INTO porschik_backups (id, created_at, type, records) VALUES ($1, $2, 'backup', $3::jsonb)",
          [randomUUID(), nowIso, JSON.stringify(nextRecords)]
        );
      }

      await txQuery(
        `INSERT INTO porschik_state (id, records, updated_at)
         VALUES (1, $1::jsonb, $2)
         ON CONFLICT (id) DO UPDATE SET records = EXCLUDED.records, updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(nextRecords), nowIso]
      );

      await txQuery(
        "INSERT INTO porschik_audit (event) VALUES ($1::jsonb)",
        [JSON.stringify({
          timestamp: nowIso,
          action: previous ? "mcp_diary_update" : "mcp_diary_create",
          source: "mcp",
          recordType: "daily_record",
          actor: authInfo?.subject || "unknown",
          operationId,
          date,
          before: previous,
          after,
          recordCount: nextRecords.length
        })]
      );

      outcome = {
        mode: "commit",
        status: previous ? "updated" : "created",
        date,
        timezone: TIMEZONE,
        previousRevision: currentRevision,
        revision: nextRevision,
        before: previous,
        after,
        written: true
      };
    }

    await txQuery(
      `INSERT INTO porschik_mcp_operations (operation_id, operation_type, target_key, request_digest, result, created_at)
       VALUES ($1, 'diary_write', $2, $3, $4::jsonb, $5)`,
      [operationId, date, requestDigest, JSON.stringify(outcome), nowIso]
    );

    return outcome;
  }, { lockKey: LOCK_KEYS.diary });
}

async function recordExpenseOrder(args = {}, { authInfo, autoImportEnabled = isAutoImportEnabled() } = {}) {
  return recordStructuredOrder(args, { authInfo, autoImportEnabled });
}

module.exports = {
  TIMEZONE,
  computeDiaryRecordRevision,
  getExpenseSummary,
  getFeedingSummary,
  readBarfData,
  recordExpenseOrder,
  writeDiaryEntry
};
