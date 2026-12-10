const {
  getExpenseSummary,
  getFeedingSummary,
  readBarfData,
  recordExpenseOrder,
  writeDiaryEntry
} = require("./_barf_ops");
const {
  authenticateMcpRequest,
  requireAnyScope
} = require("./_mcp_auth");

const SUPPORTED_PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

function setCorsHeaders(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Accept, Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id"
  );
  response.setHeader("Access-Control-Expose-Headers", "MCP-Protocol-Version, WWW-Authenticate");
  response.setHeader("Vary", "Origin");
}

function getRequestHeader(request, name) {
  const expectedName = name.toLowerCase();
  const matchingName = Object.keys(request?.headers || {}).find((headerName) => headerName.toLowerCase() === expectedName);
  return matchingName ? request.headers[matchingName] : "";
}

const MCP_TOOLS = Object.freeze([
  {
    name: "get_feeding_summary",
    title: "Get Feeding Summary",
    description: "Summarize recorded daily feeding grams, planned BARF target, incomplete days, gaps, and weight changes in Europe/Berlin local dates (default last 7 completed days, max 366 days).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        from: { type: "string", description: "Inclusive local start date (YYYY-MM-DD, Europe/Berlin)" },
        to: { type: "string", description: "Inclusive local end date (YYYY-MM-DD, Europe/Berlin)" },
        includeToday: { type: "boolean", description: "Include today's separate row without including it in the completed-day average" }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "get_expense_summary",
    title: "Get Expense Summary",
    description: "Summarize BARF food orders, purchased weight, food cost, discounts, delivery, payment confirmation totals, and price per kg in EUR cents (default last 30 completed days, max 366 days).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        from: { type: "string", description: "Inclusive local start date (YYYY-MM-DD)" },
        to: { type: "string", description: "Inclusive local end date (YYYY-MM-DD)" },
        groupBy: { type: "string", enum: ["month", "order"], default: "month" }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "read_barf_data",
    title: "Read BARF Product Data",
    description: "Paginated read of full product datasets (diary, profile, feeding_plan, expense_orders, history) across the full archive without admin credentials, sessions, or raw email bodies.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["dataset"],
      properties: {
        dataset: {
          type: "string",
          enum: ["diary", "profile", "feeding_plan", "expense_orders", "history"]
        },
        from: { type: "string", description: "Optional inclusive start date (YYYY-MM-DD)" },
        to: { type: "string", description: "Optional inclusive end date (YYYY-MM-DD)" },
        id: { type: "string", description: "Optional exact record or order ID" },
        orderNumber: { type: "string", description: "Optional exact order number for expense_orders" },
        snapshotId: { type: "string", description: "Optional snapshot ID to inspect read-only product data from history without restoring" },
        cursor: { type: "string", description: "Opaque pagination cursor from previous response" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 50 }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "write_diary_entry",
    title: "Write Diary Entry",
    description: "Preview or atomically commit a surgical diary update (weightKg and/or specific meal slots) with optimistic expectedRevision check and operationId idempotency. Only on explicit user request.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "date", "expectedRevision", "operationId"],
      properties: {
        mode: { type: "string", enum: ["preview", "commit"] },
        date: { type: "string", description: "Local date (YYYY-MM-DD, Europe/Berlin)" },
        expectedRevision: { type: "string", description: "Expected record revision key ('none' to create a new date, or 'rev_...')" },
        operationId: { type: "string", description: "Stable idempotency key for this write request" },
        weightKg: { type: ["number", "null"], minimum: 1, maximum: 20 },
        meals: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["slot"],
            properties: {
              slot: { type: "integer", minimum: 1, maximum: 4 },
              grams: { type: ["number", "null"], minimum: 1, maximum: 1000 },
              skipped: { type: "boolean" }
            }
          }
        }
      }
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: "record_expense_order",
    title: "Record Expense Order",
    description: "Preview or atomically record a single EUR food order with cent-exact validation and full-history deduplication. Server enforces manual (orders:write) vs BARFEXPRESS import (barfexpress:import) permissions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "merchant", "orderDate", "dateBasis", "currency", "paymentStatus", "items", "totalCents"],
      properties: {
        mode: { type: "string", enum: ["preview", "commit"] },
        source: { type: "string", enum: ["manual", "barfexpress_import"] },
        operationId: { type: "string" },
        merchant: { type: "string" },
        orderNumber: { type: ["string", "null"] },
        orderDate: { type: "string", description: "YYYY-MM-DD" },
        dateBasis: { type: "string", enum: ["order_date", "invoice_date", "payment_date", "manual"] },
        currency: { type: "string", enum: ["EUR"] },
        paymentStatus: { type: "string", enum: ["paid", "unpaid", "pending", "unknown"] },
        items: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "quantity", "lineTotalCents"],
            properties: {
              name: { type: "string" },
              quantity: { type: "integer", minimum: 1 },
              weightGrams: { type: ["integer", "null"], minimum: 1 },
              lineTotalCents: { type: "integer", minimum: 0 }
            }
          }
        },
        discountCents: { type: "integer", minimum: 0, default: 0 },
        deliveryCents: { type: "integer", minimum: 0, default: 0 },
        totalCents: { type: "integer", minimum: 0 },
        category: { type: "string" },
        description: { type: "string" },
        evidenceType: {
          type: "string",
          enum: ["order_confirmation", "invoice", "payment_confirmation", "delivery_only", "shipping_update", "cancellation", "refund", "manual"]
        },
        sourceDigest: { type: ["string", "null"] }
      }
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  }
]);

function requiredScopesForToolCall(toolName, args = {}) {
  if (toolName === "get_feeding_summary") return ["feeding:read"];
  if (toolName === "get_expense_summary") return ["expenses:read"];
  if (toolName === "read_barf_data") {
    const dataset = String(args?.dataset || "").trim();
    if (dataset === "expense_orders") return ["expenses:read"];
    if (dataset === "history") return ["feeding:read", "expenses:read"];
    return ["feeding:read"];
  }
  if (toolName === "write_diary_entry") return ["diary:write"];
  if (toolName === "record_expense_order") {
    const requestedSource = String(args?.source || "").trim();
    if (requestedSource === "barfexpress_import") return ["barfexpress:import"];
    if (requestedSource === "manual") return ["orders:write"];
    return ["orders:write", "barfexpress:import"];
  }
  return null;
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: data === undefined ? { code, message } : { code, message, data }
  };
}

function parseBody(request) {
  if (request.body === undefined || request.body === null) return null;
  if (typeof request.body === "string") {
    return JSON.parse(request.body);
  }
  if (Buffer.isBuffer(request.body)) {
    return JSON.parse(request.body.toString("utf8"));
  }
  return request.body;
}

async function executeTool(toolName, args, { authInfo }) {
  if (toolName === "get_feeding_summary") {
    return getFeedingSummary(args);
  }
  if (toolName === "get_expense_summary") {
    return getExpenseSummary(args);
  }
  if (toolName === "read_barf_data") {
    return readBarfData(args, { authInfo });
  }
  if (toolName === "write_diary_entry") {
    return writeDiaryEntry(args, { authInfo });
  }
  if (toolName === "record_expense_order") {
    return recordExpenseOrder(args, { authInfo });
  }
  const error = new Error(`Unknown tool: ${toolName}`);
  error.code = -32602;
  throw error;
}

module.exports = async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.status(204).end();
    return;
  }
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST, OPTIONS");
    response.status(405).json({ error: "Method not allowed" });
    return;
  }

  const requestedProtocolVersion = String(getRequestHeader(request, "MCP-Protocol-Version") || "").trim();
  const responseProtocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedProtocolVersion)
    ? requestedProtocolVersion
    : DEFAULT_PROTOCOL_VERSION;
  response.setHeader("MCP-Protocol-Version", responseProtocolVersion);

  const auth = await authenticateMcpRequest(request);
  if (!auth.ok) {
    if (auth.wwwAuthenticate) {
      response.setHeader("WWW-Authenticate", auth.wwwAuthenticate);
    }
    response.status(auth.statusCode).json({
      error: auth.error,
      error_description: auth.errorDescription
    });
    return;
  }

  let payload;
  try {
    payload = parseBody(request);
  } catch {
    response.status(400).json(jsonRpcError(null, -32700, "Parse error"));
    return;
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.jsonrpc !== "2.0" || typeof payload.method !== "string") {
    response.status(400).json(jsonRpcError(payload?.id ?? null, -32600, "Invalid Request"));
    return;
  }

  const { id, method, params = {} } = payload;

  if (id === undefined && method.startsWith("notifications/")) {
    response.status(202).end();
    return;
  }

  if (method === "initialize") {
    const requestedInitializeVersion = String(params?.protocolVersion || "");
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedInitializeVersion)
      ? requestedInitializeVersion
      : DEFAULT_PROTOCOL_VERSION;
    response.setHeader("MCP-Protocol-Version", protocolVersion);
    response.status(200).json(jsonRpcResult(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false }
      },
      serverInfo: {
        name: "porshik-barf-mcp",
        version: "1.0.0"
      }
    }));
    return;
  }

  if (method === "ping") {
    response.status(200).json(jsonRpcResult(id, {}));
    return;
  }

  if (method === "tools/list") {
    response.status(200).json(jsonRpcResult(id, { tools: MCP_TOOLS }));
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params?.name || "");
    const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const requiredScopes = requiredScopesForToolCall(toolName, toolArgs);
    if (!requiredScopes) {
      response.status(200).json(jsonRpcError(id, -32602, `Unknown tool: ${toolName}`));
      return;
    }

    const scopeCheck = requireAnyScope(auth.authInfo, requiredScopes, auth.resourceMetadataUrl);
    if (!scopeCheck.ok) {
      response.setHeader("WWW-Authenticate", scopeCheck.wwwAuthenticate);
      response.status(403).json({
        error: scopeCheck.error,
        error_description: scopeCheck.errorDescription,
        required_scopes: scopeCheck.requiredScopes
      });
      return;
    }

    try {
      const result = await executeTool(toolName, toolArgs, { authInfo: auth.authInfo });
      response.status(200).json(jsonRpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false
      }));
    } catch (error) {
      if (error?.statusCode === 403 && error?.oauthError === "insufficient_scope") {
        const challenge = requireAnyScope(auth.authInfo, error.requiredScopes || requiredScopes, auth.resourceMetadataUrl);
        response.setHeader("WWW-Authenticate", challenge.wwwAuthenticate);
        response.status(403).json({
          error: "insufficient_scope",
          error_description: error.message,
          required_scopes: error.requiredScopes || requiredScopes
        });
        return;
      }
      if (error?.statusCode === 400) {
        response.status(200).json(jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ status: "invalid_request", error: error.message }) }],
          structuredContent: { status: "invalid_request", error: error.message },
          isError: true
        }));
        return;
      }
      response.status(200).json(jsonRpcError(id, -32603, error?.message || "Internal server error"));
    }
    return;
  }

  response.status(200).json(jsonRpcError(id, -32601, `Method not found: ${method}`));
};

module.exports.MCP_TOOLS = MCP_TOOLS;
module.exports.requiredScopesForToolCall = requiredScopesForToolCall;
