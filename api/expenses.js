const { authorizeRequest } = require("./_auth");
const { LOCK_KEYS, withTransaction } = require("./_db");
const { normalizeExpenseOrder, readExpenseOrders, writeExpenseOrders } = require("./_expenses");
const { findStructuredConflictForLegacy, projectStructuredOrderToUiRow, readStructuredOrders } = require("./_orders");

async function readStructuredOrdersSafe(queryFn) {
  try {
    return await (queryFn ? readStructuredOrders(queryFn) : readStructuredOrders());
  } catch {
    return { storageReady: false, orders: [] };
  }
}

function mergeOrdersForAuthenticatedUi(legacyOrders, structuredOrders) {
  const projected = (structuredOrders || []).map(projectStructuredOrderToUiRow);
  return [...(legacyOrders || []), ...projected].sort(
    (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
  );
}

module.exports = async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method === "GET") {
    try {
      const [legacy, session] = await Promise.all([
        readExpenseOrders(),
        authorizeRequest(request)
      ]);
      if (!session) {
        response.status(200).json(legacy);
        return;
      }
      const structured = await readStructuredOrdersSafe();
      response.status(200).json({
        storageReady: legacy.storageReady,
        orders: mergeOrdersForAuthenticatedUi(legacy.orders, structured.orders)
      });
    } catch {
      response.status(500).json({ error: "Не удалось загрузить расходы" });
    }
    return;
  }

  const session = await authorizeRequest(request);
  if (!session) {
    response.status(401).json({ error: "Нужен вход администратора" });
    return;
  }

  try {
    const body = typeof request.body === "string" ? JSON.parse(request.body) : (request.body || {});
    if (request.method === "POST") {
      const order = normalizeExpenseOrder(body);
      const replaceId = String(body.replaceId || order.id);
      const merged = await withTransaction(async (txQuery) => {
        const current = await readExpenseOrders({ queryFn: txQuery });
        const structured = await readStructuredOrdersSafe(txQuery);
        if (structured.orders.some((item) => item.id === replaceId)) {
          const error = new Error("Импортированный или структурированный заказ нельзя перезаписать через ручную форму");
          error.statusCode = 409;
          throw error;
        }
        const structuredConflict = findStructuredConflictForLegacy(order, structured.orders);
        if (structuredConflict) {
          const error = new Error("Похожий заказ уже есть в импортированной или структурированной истории");
          error.statusCode = 409;
          throw error;
        }
        const orders = current.orders.filter((item) => item.id !== replaceId && item.id !== order.id);
        orders.push(order);
        const savedLegacy = await writeExpenseOrders(orders, { queryFn: txQuery });
        return mergeOrdersForAuthenticatedUi(savedLegacy, structured.orders);
      }, { lockKey: LOCK_KEYS.expenses });
      response.status(200).json({ orders: merged, storageReady: true });
      return;
    }
    if (request.method === "DELETE") {
      const id = String(request.query.id || "");
      if (!id) return response.status(400).json({ error: "Не указан ID заказа" });
      const merged = await withTransaction(async (txQuery) => {
        const current = await readExpenseOrders({ queryFn: txQuery });
        const structured = await readStructuredOrdersSafe(txQuery);
        if (structured.orders.some((item) => item.id === id)) {
          const error = new Error("Импортированный или структурированный заказ нельзя удалить через ручную форму");
          error.statusCode = 409;
          throw error;
        }
        const savedLegacy = await writeExpenseOrders(
          current.orders.filter((item) => item.id !== id),
          { queryFn: txQuery }
        );
        return mergeOrdersForAuthenticatedUi(savedLegacy, structured.orders);
      }, { lockKey: LOCK_KEYS.expenses });
      response.status(200).json({ orders: merged, storageReady: true });
      return;
    }
  } catch (error) {
    response.status(error.statusCode || 400).json({ error: error.message || "Не удалось сохранить расход" });
    return;
  }

  response.setHeader("Allow", "GET, POST, DELETE");
  response.status(405).json({ error: "Method not allowed" });
};
