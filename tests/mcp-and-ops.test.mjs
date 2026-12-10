import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const auth = require("../api/_auth");
const backup = require("../api/_backup");
const db = require("../api/_db");
const profileMod = require("../api/_profile");
const expensesHandler = require("../api/expenses");
const mcpHandler = require("../api/mcp");
const mcpAuth = require("../api/_mcp_auth");
const metadataHandler = require("../api/oauth-protected-resource");
const weightsHandler = require("../api/weights");

function base64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function signHs256Jwt(payload, secret) {
  const header = { alg: "HS256", typ: "JWT" };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput).digest();
  return `${signingInput}.${base64Url(sig)}`;
}

function createMockResponse() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    ended: false,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.ended = true;
      return this;
    },
    send(payload) {
      this.body = payload;
      this.ended = true;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    }
  };
}

function createInMemoryDb(initial = {}) {
  const state = {
    records: structuredClone(initial.records || []),
    profile: structuredClone(initial.profile || {
      avatarUrl: "/assets/porschik-avatar.jpg",
      feedingSettings: profileMod.RECOMMENDED_FEEDING_SETTINGS,
      updatedAt: "2026-07-01T10:00:00.000Z"
    }),
    expenses: structuredClone(initial.expenses || []),
    backups: structuredClone(initial.backups || []),
    expenseSnapshots: [],
    audit: [],
    orders: structuredClone(initial.orders || []),
    orderItems: structuredClone(initial.orderItems || []),
    mcpOperations: new Map(),
    systemFlags: new Map(),
    users: [{ email: "owner@example.test" }],
    sessions: []
  };

  async function runSql(text, params = []) {
    const sql = String(text).replace(/\s+/g, " ").trim();

    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql) || /^SELECT pg_advisory_xact_lock/i.test(sql)) {
      return [];
    }

    if (sql.startsWith("SELECT records, profile, expenses, updated_at FROM porschik_state")) {
      return [{
        records: structuredClone(state.records),
        profile: structuredClone(state.profile),
        expenses: structuredClone(state.expenses),
        updated_at: "2026-07-01T10:00:00.000Z"
      }];
    }
    if (sql.startsWith("SELECT records FROM porschik_state")) {
      return [{ records: structuredClone(state.records) }];
    }
    if (sql.startsWith("SELECT profile FROM porschik_state")) {
      return [{ profile: structuredClone(state.profile) }];
    }
    if (sql.startsWith("SELECT expenses FROM porschik_state")) {
      return [{ expenses: structuredClone(state.expenses) }];
    }
    if (sql.startsWith("INSERT INTO porschik_state (id, records, updated_at)")) {
      state.records = JSON.parse(params[0]);
      return [];
    }
    if (sql.startsWith("INSERT INTO porschik_state (id, profile, updated_at)")) {
      state.profile = JSON.parse(params[0]);
      return [];
    }
    if (sql.startsWith("INSERT INTO porschik_state (id, expenses, updated_at)")) {
      state.expenses = JSON.parse(params[0]);
      return [];
    }
    if (sql.startsWith("DELETE FROM porschik_order_items")) {
      state.orderItems = [];
      return [];
    }
    if (sql.startsWith("DELETE FROM porschik_orders")) {
      state.orders = [];
      return [];
    }
    if (sql.startsWith("DELETE FROM porschik_mcp_operations WHERE operation_type = 'diary_write'")) {
      for (const [operationId, operation] of state.mcpOperations) {
        if (operation.operation_type === "diary_write") state.mcpOperations.delete(operationId);
      }
      return [];
    }
    if (sql.startsWith("DELETE FROM porschik_mcp_operations")) {
      state.mcpOperations.clear();
      return [];
    }
    if (sql.startsWith("SELECT value FROM porschik_system_flags")) {
      const value = state.systemFlags.get(params[0]);
      return value === undefined ? [] : [{ value: structuredClone(value) }];
    }
    if (sql.startsWith("INSERT INTO porschik_system_flags")) {
      state.systemFlags.set(params[0], JSON.parse(params[1]));
      return [];
    }
    if (sql.startsWith("DELETE FROM porschik_system_flags")) {
      state.systemFlags.delete(params[0]);
      return [];
    }
    if (sql.startsWith("INSERT INTO porschik_backups")) {
      if (params.length === 3) {
        const type = sql.includes("'backup'") ? "backup" : "snapshot";
        state.backups.push({
          id: params[0],
          created_at: params[1],
          type,
          records: JSON.parse(params[2])
        });
      } else {
        state.backups.push({
          id: params[0],
          created_at: params[1],
          type: params[2],
          records: JSON.parse(params[3])
        });
      }
      return [];
    }
    if (sql.startsWith("SELECT id FROM porschik_backups WHERE type = 'backup'")) {
      return state.backups
        .filter((item) => item.type === "backup" && item.created_at >= params[0] && item.created_at < params[1])
        .slice(0, 1)
        .map((item) => ({ id: item.id }));
    }
    if (sql.startsWith("SELECT id, created_at, type FROM porschik_backups WHERE type = $1")) {
      return state.backups
        .filter((item) => item.type === params[0])
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map(({ id, created_at, type }) => ({ id, created_at, type }));
    }
    if (sql.startsWith("SELECT id, created_at, type FROM porschik_backups ORDER BY")) {
      return state.backups
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map(({ id, created_at, type }) => ({ id, created_at, type }));
    }
    if (sql.startsWith("SELECT id, created_at, type, records FROM porschik_backups WHERE id = $1")) {
      const found = state.backups.find((item) => item.id === params[0]);
      return found ? [structuredClone(found)] : [];
    }
    if (sql.startsWith("SELECT records FROM porschik_backups WHERE id = $1")) {
      const found = state.backups.find((item) => item.id === params[0]);
      return found ? [{ records: structuredClone(found.records) }] : [];
    }
    if (sql.startsWith("INSERT INTO porschik_expense_snapshots")) {
      state.expenseSnapshots.push({
        id: params[0],
        created_at: params[1],
        orders: JSON.parse(params[2])
      });
      return [];
    }
    if (sql.startsWith("SELECT id, created_at, orders FROM porschik_expense_snapshots WHERE id = $1")) {
      const found = state.expenseSnapshots.find((s) => s.id === params[0]);
      return found ? [structuredClone(found)] : [];
    }
    if (sql.startsWith("SELECT id, created_at, orders FROM porschik_expense_snapshots ORDER BY")) {
      return structuredClone(state.expenseSnapshots).sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    if (sql.startsWith("INSERT INTO porschik_audit")) {
      state.audit.push({
        id: String(state.audit.length + 1),
        created_at: new Date().toISOString(),
        event: JSON.parse(params[0])
      });
      return [];
    }
    if (sql.startsWith("SELECT id, created_at, event FROM porschik_audit ORDER BY")) {
      return structuredClone(state.audit).sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    if (sql.startsWith("SELECT id, source, merchant")) {
      return structuredClone(state.orders).sort(
        (a, b) => String(b.order_date).localeCompare(String(a.order_date)) || String(b.id).localeCompare(String(a.id))
      );
    }
    if (sql.startsWith("SELECT id, order_id, line_index")) {
      return structuredClone(state.orderItems).sort((a, b) => a.line_index - b.line_index);
    }
    if (sql.startsWith("INSERT INTO porschik_orders")) {
      state.orders.push({
        id: params[0],
        source: params[1],
        merchant: params[2],
        merchant_normalized: params[3],
        order_number: params[4],
        order_number_normalized: params[5],
        order_key: params[6],
        order_date: params[7],
        date_basis: params[8],
        currency: params[9],
        payment_status: params[10],
        subtotal_cents: params[11],
        discount_cents: params[12],
        delivery_cents: params[13],
        total_cents: params[14],
        total_weight_grams: params[15],
        category: params[16],
        description: params[17],
        evidence_type: params[18],
        source_digest: params[19],
        operation_id: params[20],
        revision: 1,
        created_at: params[21],
        updated_at: params[21]
      });
      return [];
    }
    if (sql.startsWith("INSERT INTO porschik_order_items")) {
      state.orderItems.push({
        id: params[0],
        order_id: params[1],
        line_index: params[2],
        name: params[3],
        quantity: params[4],
        weight_grams: params[5],
        line_total_cents: params[6]
      });
      return [];
    }
    if (sql.startsWith("UPDATE porschik_orders SET payment_status = 'paid'")) {
      const target = state.orders.find((row) => row.id === params[0]);
      if (target) {
        target.payment_status = "paid";
        if (params[1]) target.evidence_type = params[1];
        if (params[2]) target.source_digest = params[2];
        target.revision = params[3];
        target.updated_at = params[4];
      }
      return [];
    }
    if (sql.startsWith("SELECT request_digest, result FROM porschik_mcp_operations")) {
      const row = state.mcpOperations.get(params[0]);
      return row ? [structuredClone(row)] : [];
    }
    if (sql.startsWith("INSERT INTO porschik_mcp_operations")) {
      if (!state.mcpOperations.has(params[0])) {
        const operationType = sql.match(/VALUES\s*\(\$1,\s*'([^']+)'/i)?.[1] || null;
        state.mcpOperations.set(params[0], {
          operation_id: params[0],
          operation_type: operationType,
          target_key: params[1],
          request_digest: params[2],
          result: JSON.parse(params[3]),
          created_at: params[4]
        });
      }
      return [];
    }
    if (sql.startsWith("SELECT email, created_at, expires_at FROM porschik_sessions")) {
      const found = state.sessions.find((s) => s.token_hash === params[0]);
      return found ? [{
        email: found.email,
        created_at: found.created_at || "2026-07-01T00:00:00.000Z",
        expires_at: found.expires_at || "2036-07-01T00:00:00.000Z"
      }] : [];
    }
    if (sql.startsWith("SELECT email FROM porschik_users ORDER BY")) {
      return structuredClone(state.users);
    }
    if (sql.startsWith("SELECT email FROM porschik_users")) {
      return params.length ? state.users.filter((u) => u.email === params[0]) : structuredClone(state.users);
    }

    throw new Error(`Unhandled SQL in test double: ${sql}`);
  }

  return { state, runSql };
}

function withEnv(vars, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

async function callMcp(body, { token = null, headers = {} } = {}) {
  const reqHeaders = {
    host: "porshik.example.test",
    "x-forwarded-proto": "https",
    ...headers
  };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  const req = {
    method: "POST",
    url: "/api/mcp",
    headers: reqHeaders,
    body
  };
  const res = createMockResponse();
  await mcpHandler(req, res);
  return res;
}

const TEST_SECRET = "isolated-test-hmac-secret-not-for-production";
const TEST_ENV = {
  DATABASE_URL: "postgres://synthetic:synthetic@localhost:5432/synthetic_test",
  MCP_OAUTH_ISSUER: "https://auth.example.test",
  MCP_OAUTH_AUDIENCE: "https://porshik.example.test/api/mcp",
  MCP_OAUTH_AUTHORIZATION_SERVERS: "https://auth.example.test",
  MCP_OAUTH_HS256_SECRET: TEST_SECRET,
  MCP_OWNER_SUBJECTS: undefined,
  MCP_ALLOWED_SUBJECTS: "owner-user,reader-user",
  MCP_IMPORTER_SUBJECTS: "barfexpress-importer",
  ADMIN_GOOGLE_EMAIL: "owner@example.test",
  BARFEXPRESS_AUTO_IMPORT_ENABLED: undefined
};

function makeToken({
  sub = "owner-user",
  scope = "feeding:read expenses:read diary:write orders:write",
  iss = TEST_ENV.MCP_OAUTH_ISSUER,
  aud = TEST_ENV.MCP_OAUTH_AUDIENCE,
  exp = Math.floor(Date.now() / 1000) + 3600,
  nbf = Math.floor(Date.now() / 1000) - 10,
  secret = TEST_SECRET,
  extraClaims = {}
} = {}) {
  const payload = { sub, scope, iss, aud, ...extraClaims };
  if (exp !== null && exp !== undefined) payload.exp = exp;
  if (nbf !== null && nbf !== undefined) payload.nbf = nbf;
  return signHs256Jwt(payload, secret);
}

test("companion skill has exact approved name and description without secrets", () => {
  const skillPath = path.resolve(process.cwd(), "skills/porshik-barf/SKILL.md");
  const content = fs.readFileSync(skillPath, "utf8");
  assert.match(content, /^---\nname: porshik-barf\n/);
  assert.match(
    content,
    /description: >-\n  Вызывай, когда пользователь просит найти или проанализировать данные\n  BARF-калькулятора Поршика: кормления, вес, заказы или расходы; либо прямо\n  просит внести или исправить вес или приём пищи, или записать покупку корма\.\n  Также вызывай, когда согласованная проверка iCloud нашла письмо BARFEXPRESS\n  о заказе, счёте или оплате\. Не вызывай для общих советов по кормлению\n  или писем только о доставке\./
  );
  assert.doesNotMatch(content, /@gmail\.com|@icloud\.com|neon\.tech|Bearer\s+[A-Za-z0-9._-]+/i);
});

test("OAuth 2.1 protected resource metadata and closed auth enforcement", async () => {
  await withEnv(TEST_ENV, async () => {
    const metaRes = createMockResponse();
    metadataHandler({
      method: "GET",
      headers: { host: "porshik.example.test", "x-forwarded-proto": "https" }
    }, metaRes);
    assert.equal(metaRes.statusCode, 200);
    assert.equal(metaRes.body.resource, "https://porshik.example.test/api/mcp");
    assert.deepEqual(metaRes.body.authorization_servers, ["https://auth.example.test"]);
    assert.deepEqual(metaRes.body.bearer_methods_supported, ["header"]);
    assert.deepEqual(metaRes.body.scopes_supported, ["openid", "email", ...mcpAuth.MCP_SCOPES]);

    // Missing Bearer token -> 401 with WWW-Authenticate resource_metadata
    const noAuth = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(noAuth.statusCode, 401);
    assert.match(noAuth.headers["www-authenticate"], /resource_metadata="https:\/\/porshik\.example\.test\/\.well-known\/oauth-protected-resource\/api\/mcp"/);

    // Browser Google cookie alone is NEVER accepted on /api/mcp
    const cookieOnly = await callMcp(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { headers: { cookie: "porschik_session=some-browser-session-cookie" } }
    );
    assert.equal(cookieOnly.statusCode, 401);

    // Wrong issuer, wrong audience, expired, missing exp, unlisted subject -> 401
    for (const badToken of [
      makeToken({ iss: "https://evil.example.test" }),
      makeToken({ aud: "https://other.example.test/api/mcp" }),
      makeToken({ exp: Math.floor(Date.now() / 1000) - 61 }),
      makeToken({ exp: null }),
      makeToken({ sub: "stranger-user" }),
      makeToken({ secret: "wrong-secret" })
    ]) {
      const res = await callMcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { token: badToken });
      assert.equal(res.statusCode, 401);
    }

    // Importer subject carrying non-import scopes -> 403
    const overprivilegedImporter = await callMcp(
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      { token: makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import diary:write" }) }
    );
    assert.equal(overprivilegedImporter.statusCode, 403);

    const importerWithOnlyImportAndOidcScopes = await callMcp(
      { jsonrpc: "2.0", id: 41, method: "tools/list" },
      { token: makeToken({ sub: "barfexpress-importer", scope: "openid email barfexpress:import" }) }
    );
    assert.equal(importerWithOnlyImportAndOidcScopes.statusCode, 200);

    // Valid token -> initialize & tools/list returns exactly 5 tools with annotations
    const validToken = makeToken();
    const initRes = await callMcp(
      { jsonrpc: "2.0", id: 5, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { token: validToken }
    );
    assert.equal(initRes.statusCode, 200);
    assert.equal(initRes.body.result.protocolVersion, "2025-06-18");

    const listRes = await callMcp({ jsonrpc: "2.0", id: 6, method: "tools/list" }, { token: validToken });
    assert.equal(listRes.statusCode, 200);
    const toolNames = listRes.body.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "get_feeding_summary",
      "get_expense_summary",
      "read_barf_data",
      "write_diary_entry",
      "record_expense_order"
    ]);
    for (const tool of listRes.body.result.tools) {
      assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
      assert.equal(typeof tool.annotations.destructiveHint, "boolean");
      assert.equal(typeof tool.annotations.idempotentHint, "boolean");
      assert.equal(typeof tool.annotations.openWorldHint, "boolean");
    }

    // Scope enforcement per tool and dataset
    const expensesOnlyToken = makeToken({ sub: "reader-user", scope: "expenses:read" });
    const deniedFeeding = await callMcp({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "get_feeding_summary", arguments: {} }
    }, { token: expensesOnlyToken });
    assert.equal(deniedFeeding.statusCode, 403);
    assert.match(deniedFeeding.headers["www-authenticate"], /insufficient_scope/);

    const feedingOnlyToken = makeToken({ sub: "reader-user", scope: "feeding:read" });
    const deniedOrdersRead = await callMcp({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "read_barf_data", arguments: { dataset: "expense_orders" } }
    }, { token: feedingOnlyToken });
    assert.equal(deniedOrdersRead.statusCode, 403);

    const deniedDiaryWrite = await callMcp({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "write_diary_entry",
        arguments: { mode: "preview", date: "2026-07-20", expectedRevision: "none", operationId: "op-1", weightKg: 8.1 }
      }
    }, { token: feedingOnlyToken });
    assert.equal(deniedDiaryWrite.statusCode, 403);
  });
});

test("owner with advertised import scope can initialize, use tools, and remains blocked from automatic import commits", async () => {
  const mem = createInMemoryDb({
    records: [{
      id: "2026-07-10",
      date: "2026-07-10",
      weightKg: 7.5,
      meals: [
        { slot: 1, grams: 180, skipped: false },
        { slot: 2, grams: 180, skipped: false },
        { slot: 3, grams: 180, skipped: false }
      ],
      comment: ""
    }]
  });
  db.setQueryImplementationForTests(mem.runSql);

  const order = {
    source: "barfexpress_import",
    merchant: "BARFEXPRESS",
    orderNumber: "BE-2026-OAUTH",
    orderDate: "2026-07-10",
    dateBasis: "order_date",
    currency: "EUR",
    paymentStatus: "pending",
    items: [{ name: "Rind Mix", quantity: 1, weightGrams: 1000, lineTotalCents: 2500 }],
    discountCents: 0,
    deliveryCents: 0,
    totalCents: 2500,
    evidenceType: "order_confirmation",
    sourceDigest: "sha256:owner-oauth-import"
  };

  try {
    await withEnv({
      ...TEST_ENV,
      MCP_OWNER_SUBJECTS: "owner-user",
      MCP_ALLOWED_SUBJECTS: "reader-user",
      BARFEXPRESS_AUTO_IMPORT_ENABLED: "false"
    }, async () => {
      const ownerToken = makeToken({
        sub: "owner-user",
        scope: "openid email feeding:read expenses:read diary:write orders:write barfexpress:import"
      });
      const protocolHeaders = { "MCP-Protocol-Version": "2026-07-28" };

      const initialize = await callMcp({
        jsonrpc: "2.0",
        id: 201,
        method: "initialize",
        params: { protocolVersion: "2026-07-28" }
      }, { token: ownerToken, headers: protocolHeaders });
      assert.equal(initialize.statusCode, 200);
      assert.equal(initialize.body.result.protocolVersion, "2026-07-28");
      assert.equal(initialize.headers["mcp-protocol-version"], "2026-07-28");

      const initializedNotification = await callMcp({
        jsonrpc: "2.0",
        method: "notifications/initialized"
      }, { token: ownerToken, headers: protocolHeaders });
      assert.equal(initializedNotification.statusCode, 202);
      assert.equal(initializedNotification.body, null);
      assert.equal(initializedNotification.headers["mcp-protocol-version"], "2026-07-28");

      const ping = await callMcp({ jsonrpc: "2.0", id: 202, method: "ping" }, {
        token: ownerToken,
        headers: protocolHeaders
      });
      assert.equal(ping.statusCode, 200);
      assert.equal(ping.headers["mcp-protocol-version"], "2026-07-28");

      const tools = await callMcp({ jsonrpc: "2.0", id: 203, method: "tools/list" }, {
        token: ownerToken,
        headers: protocolHeaders
      });
      assert.equal(tools.statusCode, 200);
      assert.deepEqual(tools.body.result.tools.map((tool) => tool.name), [
        "get_feeding_summary",
        "get_expense_summary",
        "read_barf_data",
        "write_diary_entry",
        "record_expense_order"
      ]);
      assert.equal(tools.headers["mcp-protocol-version"], "2026-07-28");

      const feeding = await callMcp({
        jsonrpc: "2.0",
        id: 204,
        method: "tools/call",
        params: {
          name: "get_feeding_summary",
          arguments: { from: "2026-07-10", to: "2026-07-10" }
        }
      }, { token: ownerToken, headers: protocolHeaders });
      assert.equal(feeding.statusCode, 200);
      assert.equal(feeding.body.result.structuredContent.status, "ok");
      assert.equal(feeding.headers["mcp-protocol-version"], "2026-07-28");

      const commit = await callMcp({
        jsonrpc: "2.0",
        id: 205,
        method: "tools/call",
        params: { name: "record_expense_order", arguments: { ...order, mode: "commit" } }
      }, { token: ownerToken, headers: protocolHeaders });
      assert.equal(commit.statusCode, 200);
      assert.equal(commit.body.result.structuredContent.status, "needs_review");
      assert.equal(commit.body.result.structuredContent.reasonCode, "auto_import_disabled");
      assert.equal(commit.body.result.structuredContent.written, false);

      const preview = await callMcp({
        jsonrpc: "2.0",
        id: 206,
        method: "tools/call",
        params: { name: "record_expense_order", arguments: { ...order, mode: "preview" } }
      }, { token: ownerToken, headers: protocolHeaders });
      assert.equal(preview.statusCode, 200);
      assert.equal(preview.body.result.structuredContent.status, "preview");
      assert.equal(preview.body.result.structuredContent.autoImportEnabled, false);
      assert.equal(mem.state.orders.length, 0);
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("OIDC userinfo resolves verified owner email, caches lookups, and rejects invalid identities without leaking data", async () => {
  const previousFetch = globalThis.fetch;
  const previousWarn = console.warn;
  const warnings = [];
  const requests = [];
  let responseBody;
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return { ok: true, json: async () => structuredClone(responseBody) };
  };
  console.warn = (...args) => warnings.push(args);
  mcpAuth.resetMcpAuthForTests();

  try {
    await withEnv({
      ...TEST_ENV,
      MCP_OWNER_SUBJECTS: "owner@example.com",
      MCP_ALLOWED_SUBJECTS: undefined,
      MCP_IMPORTER_SUBJECTS: undefined
    }, async () => {
      const userinfoUrl = "https://auth.example.test/userinfo";
      const makeRequest = (token) => ({
        headers: {
          host: "porshik.example.test",
          "x-forwarded-proto": "https",
          authorization: `Bearer ${token}`
        }
      });
      const token = makeToken({
        sub: "google-oauth2|12345",
        scope: "openid email feeding:read",
        aud: [TEST_ENV.MCP_OAUTH_AUDIENCE, userinfoUrl]
      });
      responseBody = {
        sub: "google-oauth2|12345",
        email: "owner@example.com",
        email_verified: true
      };

      const first = await mcpAuth.authenticateMcpRequest(makeRequest(token));
      assert.equal(first.ok, true);
      assert.equal(first.authInfo.role, "owner");
      assert.equal(first.authInfo.email, "owner@example.com");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, userinfoUrl);
      assert.equal(requests[0].options.method, "GET");
      assert.equal(requests[0].options.headers.Authorization, `Bearer ${token}`);
      assert.equal(requests[0].options.headers.Accept, "application/json");
      assert.ok(requests[0].options.signal);

      const cached = await mcpAuth.authenticateMcpRequest(makeRequest(token));
      assert.equal(cached.ok, true);
      assert.equal(requests.length, 1);

      const unauthorizedLookupToken = makeToken({
        sub: "google-oauth2|no-openid",
        scope: "feeding:read",
        aud: TEST_ENV.MCP_OAUTH_AUDIENCE
      });
      const unauthorizedLookup = await mcpAuth.authenticateMcpRequest(makeRequest(unauthorizedLookupToken));
      assert.equal(unauthorizedLookup.ok, false);
      assert.equal(unauthorizedLookup.statusCode, 401);
      assert.equal(requests.length, 1);

      const unverifiedToken = makeToken({
        sub: "google-oauth2|unverified",
        scope: "openid feeding:read",
        aud: [TEST_ENV.MCP_OAUTH_AUDIENCE, userinfoUrl]
      });
      responseBody = {
        sub: "google-oauth2|unverified",
        email: "owner@example.com",
        email_verified: false
      };
      const unverified = await mcpAuth.authenticateMcpRequest(makeRequest(unverifiedToken));
      assert.equal(unverified.ok, false);
      assert.equal(unverified.statusCode, 401);
      assert.doesNotMatch(JSON.stringify(unverified), /owner@example\.com|google-oauth2\|unverified/);

      const mismatchedToken = makeToken({
        sub: "google-oauth2|expected",
        scope: "openid feeding:read",
        aud: [TEST_ENV.MCP_OAUTH_AUDIENCE, userinfoUrl]
      });
      responseBody = {
        sub: "google-oauth2|different",
        email: "owner@example.com",
        email_verified: true
      };
      const mismatched = await mcpAuth.authenticateMcpRequest(makeRequest(mismatchedToken));
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.statusCode, 401);
      assert.doesNotMatch(JSON.stringify(mismatched), /owner@example\.com|google-oauth2\|different/);

      const namespacedToken = makeToken({
        sub: "google-oauth2|namespaced",
        scope: "feeding:read",
        aud: TEST_ENV.MCP_OAUTH_AUDIENCE,
        extraClaims: {
          "https://porshik.example.test/email": " OWNER@example.com ",
          "https://porshik.example.test/email_verified": true
        }
      });
      const namespaced = await mcpAuth.authenticateMcpRequest(makeRequest(namespacedToken));
      assert.equal(namespaced.ok, true);
      assert.equal(namespaced.authInfo.email, "owner@example.com");
      assert.equal(requests.length, 3);

      const standardEmailToken = makeToken({
        sub: "google-oauth2|standard-email",
        scope: "feeding:read",
        aud: TEST_ENV.MCP_OAUTH_AUDIENCE,
        extraClaims: { email: " OWNER@example.com ", email_verified: true }
      });
      const standardEmail = await mcpAuth.authenticateMcpRequest(makeRequest(standardEmailToken));
      assert.equal(standardEmail.ok, true);
      assert.equal(standardEmail.authInfo.email, "owner@example.com");

      const unverifiedClaimToken = makeToken({
        sub: "google-oauth2|unverified-claim",
        scope: "feeding:read",
        aud: TEST_ENV.MCP_OAUTH_AUDIENCE,
        extraClaims: { email: "owner@example.com", email_verified: false }
      });
      const unverifiedClaim = await mcpAuth.authenticateMcpRequest(makeRequest(unverifiedClaimToken));
      assert.equal(unverifiedClaim.ok, false);
      assert.equal(unverifiedClaim.statusCode, 401);
      assert.equal(requests.length, 3);

      const loggedDiagnostics = JSON.stringify(warnings);
      assert.doesNotMatch(loggedDiagnostics, /owner@example\.com|Bearer |google-oauth2\|/);
      for (const [prefix, detail] of warnings) {
        assert.equal(prefix, "[mcp-auth] rejected");
        const diagnostic = JSON.parse(detail);
        assert.equal(typeof diagnostic.status, "number");
        assert.equal(typeof diagnostic.code, "string");
        assert.equal(typeof diagnostic.reason, "string");
        assert.equal(typeof diagnostic.hasSub, "boolean");
        assert.equal(typeof diagnostic.hasEmail, "boolean");
        assert.ok(Array.isArray(diagnostic.scopes));
        assert.equal(typeof diagnostic.hasAud, "boolean");
      }
    });
  } finally {
    globalThis.fetch = previousFetch;
    console.warn = previousWarn;
    mcpAuth.resetMcpAuthForTests();
  }
});

test("MCP and protected-resource endpoints allow CORS preflight before authentication", async () => {
  const assertCorsPreflight = (response, methods) => {
    assert.equal(response.statusCode, 204);
    assert.equal(response.ended, true);
    assert.equal(response.body, null);
    assert.equal(response.headers["access-control-allow-origin"], "*");
    assert.equal(response.headers["access-control-allow-methods"], methods);
    assert.match(response.headers["access-control-allow-headers"], /Authorization/);
    assert.match(response.headers["access-control-allow-headers"], /MCP-Protocol-Version/);
    assert.match(response.headers["access-control-expose-headers"], /MCP-Protocol-Version/);
    assert.match(response.headers["access-control-expose-headers"], /WWW-Authenticate/);
    assert.equal(response.headers.vary, "Origin");
  };

  await withEnv({
    ...TEST_ENV,
    MCP_OAUTH_ISSUER: undefined,
    MCP_OAUTH_HS256_SECRET: undefined,
    MCP_OAUTH_JWKS_URI: undefined,
    MCP_OAUTH_PUBLIC_KEY_PEM: undefined,
    MCP_OAUTH_INTROSPECTION_URL: undefined,
    MCP_ALLOWED_SUBJECTS: undefined,
    MCP_IMPORTER_SUBJECTS: undefined
  }, async () => {
    const mcpResponse = createMockResponse();
    await mcpHandler({ method: "OPTIONS", headers: {} }, mcpResponse);
    assertCorsPreflight(mcpResponse, "GET, POST, OPTIONS");

    const metadataResponse = createMockResponse();
    metadataHandler({ method: "OPTIONS", headers: {} }, metadataResponse);
    assertCorsPreflight(metadataResponse, "GET, HEAD, OPTIONS");
  });
});

test("JWT issuer comparison normalizes trailing slashes and applies 60-second clock skew", async () => {
  await withEnv({ ...TEST_ENV, MCP_OWNER_SUBJECTS: "owner-user", MCP_ALLOWED_SUBJECTS: undefined }, async () => {
    const now = Math.floor(Date.now() / 1000);
    const withinSkew = makeToken({
      sub: "owner-user",
      iss: `${TEST_ENV.MCP_OAUTH_ISSUER}/`,
      exp: now - 30,
      nbf: now + 30
    });
    const accepted = await mcpAuth.authenticateMcpRequest({
      headers: {
        host: "porshik.example.test",
        "x-forwarded-proto": "https",
        authorization: `Bearer ${withinSkew}`
      }
    });
    assert.equal(accepted.ok, true);

    for (const token of [
      makeToken({ sub: "owner-user", exp: now - 61 }),
      makeToken({ sub: "owner-user", nbf: now + 120 }),
      makeToken({ sub: "owner-user", exp: String(now + 3600) }),
      makeToken({ sub: "owner-user", exp: null })
    ]) {
      const rejected = await mcpAuth.authenticateMcpRequest({
        headers: {
          host: "porshik.example.test",
          "x-forwarded-proto": "https",
          authorization: `Bearer ${token}`
        }
      });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.statusCode, 401);
    }
  });
});

test("feeding summary handles gaps, skipped meals, incomplete days, unavailable DB, and no_data", async () => {
  const mem = createInMemoryDb({
    records: [
      { id: "2026-07-10", date: "2026-07-10", weightKg: 7.5, meals: [{ slot: 1, grams: 180, skipped: false }, { slot: 2, grams: 180, skipped: false }, { slot: 3, grams: 180, skipped: false }], comment: "" },
      { id: "2026-07-11", date: "2026-07-11", weightKg: null, meals: [{ slot: 1, grams: 180, skipped: false }, { slot: 2, grams: null, skipped: true }, { slot: 3, grams: 170, skipped: false }], comment: "" },
      // 2026-07-12 intentionally missing (gap)
      { id: "2026-07-13", date: "2026-07-13", weightKg: 7.8, meals: [{ slot: 1, grams: 190, skipped: false }], comment: "partial" }
    ]
  });

  db.setQueryImplementationForTests(mem.runSql);
  try {
    await withEnv(TEST_ENV, async () => {
      const token = makeToken({ scope: "feeding:read" });
      const res = await callMcp({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "get_feeding_summary",
          arguments: { from: "2026-07-10", to: "2026-07-13" }
        }
      }, { token });
      assert.equal(res.statusCode, 200);
      const data = res.body.result.structuredContent;
      assert.equal(data.status, "ok");
      assert.equal(data.timezone, "Europe/Berlin");
      assert.deepEqual(data.days.filter((d) => !d.hasRecord).map((d) => d.date), ["2026-07-12"]);
      assert.deepEqual(data.days.filter((d) => d.isIncomplete).map((d) => d.date), ["2026-07-13"]);
      assert.equal(data.days.reduce((sum, d) => sum + d.meals.filter((m) => m.skipped).length, 0), 1);
      assert.equal(data.summary.daysWithRecords, 3);
      assert.equal(data.summary.completedDaysCount, 2);
      assert.equal(data.summary.weightChange.deltaKg, 0.3);

      // Empty range -> no_data
      const emptyRes = await callMcp({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "get_feeding_summary",
          arguments: { from: "2026-01-01", to: "2026-01-07" }
        }
      }, { token });
      assert.equal(emptyRes.body.result.structuredContent.status, "no_data");
    });

    // Missing DATABASE_URL -> unavailable (never silently falls back to seedRecords)
    await withEnv({ ...TEST_ENV, DATABASE_URL: undefined, POSTGRES_URL: undefined }, async () => {
      const token = makeToken({ scope: "feeding:read" });
      const res = await callMcp({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "get_feeding_summary",
          arguments: { from: "2026-07-10", to: "2026-07-13" }
        }
      }, { token });
      assert.equal(res.body.result.structuredContent.status, "unavailable");
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("surgical diary edit preserves other slots, enforces revision/idempotency, and serializes with manual writes", async () => {
  const mem = createInMemoryDb({
    records: [
      {
        id: "2026-07-15",
        date: "2026-07-15",
        weightKg: 8.0,
        meals: [
          { slot: 1, grams: 180, skipped: false },
          { slot: 2, grams: 175, skipped: false },
          { slot: 3, grams: 190, skipped: false }
        ],
        comment: "Исходный комментарий"
      },
      {
        id: "2026-07-14",
        date: "2026-07-14",
        weightKg: 7.9,
        meals: [{ slot: 1, grams: 170, skipped: false }],
        comment: "Вчера"
      }
    ]
  });

  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });

  db.setQueryImplementationForTests(mem.runSql);
  try {
    await withEnv(TEST_ENV, async () => {
      const token = makeToken({ scope: "feeding:read diary:write" });

      // 1. Read diary via read_barf_data to obtain expectedRevision
      const readRes = await callMcp({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "read_barf_data", arguments: { dataset: "diary", from: "2026-07-15", to: "2026-07-15" } }
      }, { token });
      const entry = readRes.body.result.structuredContent.items[0];
      assert.equal(entry.date, "2026-07-15");
      assert.match(entry.revision, /^rev_/);

      // 2. Preview surgical edit of slot 2 only (does not write)
      const previewRes = await callMcp({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "write_diary_entry",
          arguments: {
            mode: "preview",
            date: "2026-07-15",
            expectedRevision: entry.revision,
            operationId: "diary-op-1",
            meals: [{ slot: 2, grams: 205, skipped: false }]
          }
        }
      }, { token });
      const preview = previewRes.body.result.structuredContent;
      assert.equal(preview.status, "preview");
      assert.equal(preview.written, false);
      assert.equal(preview.after.meals[1].grams, 205);
      assert.equal(mem.state.records.find((r) => r.date === "2026-07-15").meals[1].grams, 175);

      // 3. Commit surgical edit of slot 2 only
      const commitRes = await callMcp({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "write_diary_entry",
          arguments: {
            mode: "commit",
            date: "2026-07-15",
            expectedRevision: entry.revision,
            operationId: "diary-op-1",
            meals: [{ slot: 2, grams: 205, skipped: false }]
          }
        }
      }, { token });
      const committed = commitRes.body.result.structuredContent;
      assert.equal(committed.status, "updated");
      assert.equal(committed.written, true);
      const updated = mem.state.records.find((r) => r.date === "2026-07-15");
      assert.deepEqual(updated.meals, [
        { slot: 1, grams: 180, skipped: false },
        { slot: 2, grams: 205, skipped: false },
        { slot: 3, grams: 190, skipped: false }
      ]);
      assert.equal(updated.weightKg, 8.0);
      assert.equal(updated.comment, "Исходный комментарий");
      assert.equal(mem.state.records.find((r) => r.date === "2026-07-14").comment, "Вчера");

      // 4. Replay same operationId -> idempotentReplay: true, no second write
      const backupsBeforeReplay = mem.state.backups.length;
      const replayRes = await callMcp({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "write_diary_entry",
          arguments: {
            mode: "commit",
            date: "2026-07-15",
            expectedRevision: entry.revision,
            operationId: "diary-op-1",
            meals: [{ slot: 2, grams: 205, skipped: false }]
          }
        }
      }, { token });
      assert.equal(replayRes.body.result.structuredContent.idempotentReplay, true);
      assert.equal(mem.state.backups.length, backupsBeforeReplay);

      // 5. Stale expectedRevision with new operationId -> conflict / revision_mismatch
      const conflictRes = await callMcp({
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: {
          name: "write_diary_entry",
          arguments: {
            mode: "commit",
            date: "2026-07-15",
            expectedRevision: entry.revision,
            operationId: "diary-op-2",
            meals: [{ slot: 2, grams: 220, skipped: false }]
          }
        }
      }, { token });
      assert.equal(conflictRes.body.result.structuredContent.status, "conflict");
      assert.equal(conflictRes.body.result.structuredContent.reasonCode, "revision_mismatch");
      assert.equal(conflictRes.body.result.structuredContent.written, false);
      assert.equal(mem.state.records.find((r) => r.date === "2026-07-15").meals[1].grams, 205);

      // 6. Concurrent manual POST /api/weights + MCP write_diary_entry on different dates preserve both
      const manualRes = createMockResponse();
      await Promise.all([
        weightsHandler({
          method: "POST",
          headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
          body: { date: "2026-07-16", weightKg: 8.15, meals: [{ slot: 1, grams: 185, skipped: false }] }
        }, manualRes),
        callMcp({
          jsonrpc: "2.0",
          id: 25,
          method: "tools/call",
          params: {
            name: "write_diary_entry",
            arguments: {
              mode: "commit",
              date: "2026-07-17",
              expectedRevision: "none",
              operationId: "diary-op-3",
              meals: [{ slot: 1, grams: 195, skipped: false }]
            }
          }
        }, { token })
      ]);
      assert.equal(manualRes.statusCode, 200);
      assert.ok(mem.state.records.some((r) => r.date === "2026-07-16" && r.weightKg === 8.15));
      assert.ok(mem.state.records.some((r) => r.date === "2026-07-17" && r.meals[0].grams === 195));
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("order recording enforces auto-import off by default, full-history dedup, concurrency, privacy, and backups", async () => {
  const mem = createInMemoryDb({
    expenses: [
      {
        id: "legacy-1",
        date: "2026-03-10",
        type: "Мясо",
        description: "Ручная запись в марте",
        kilograms: 10,
        pricePerKg: 5,
        deliveryCost: 5,
        totalCost: 55
      }
    ]
  });

  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });

  const sampleBarfexpressOrder = {
    mode: "commit",
    source: "barfexpress_import",
    merchant: "BARFEXPRESS",
    orderNumber: "BE-2026-0001",
    orderDate: "2026-02-05",
    dateBasis: "order_date",
    currency: "EUR",
    paymentStatus: "pending",
    items: [
      { name: "Rind Mix", quantity: 10, weightGrams: 5000, lineTotalCents: 2500 },
      { name: "Huhn Mix", quantity: 6, weightGrams: 3000, lineTotalCents: 1800 }
    ],
    discountCents: 300,
    deliveryCents: 499,
    totalCents: 4499,
    evidenceType: "order_confirmation",
    sourceDigest: "sha256:synthetic-digest-0001"
  };

  db.setQueryImplementationForTests(mem.runSql);
  try {
    // Part A: Auto-import is OFF by default
    await withEnv(TEST_ENV, async () => {
      const importerToken = makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import" });
      const ownerToken = makeToken({ sub: "owner-user", scope: "expenses:read orders:write" });

      // Importer cannot pretend to be manual orders:write
      const forbiddenManual = await callMcp({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: { ...sampleBarfexpressOrder, source: "manual" }
        }
      }, { token: importerToken });
      assert.equal(forbiddenManual.statusCode, 403);

      // Authorized non-importer without barfexpress:import cannot submit barfexpress_import
      const forbiddenImport = await callMcp({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: sampleBarfexpressOrder
        }
      }, { token: ownerToken });
      assert.equal(forbiddenImport.statusCode, 403);

      // Importer commit fails closed while auto-import is disabled
      const disabledCommit = await callMcp({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: sampleBarfexpressOrder
        }
      }, { token: importerToken });
      assert.equal(disabledCommit.body.result.structuredContent.status, "needs_review");
      assert.equal(disabledCommit.body.result.structuredContent.reasonCode, "auto_import_disabled");
      assert.equal(disabledCommit.body.result.structuredContent.written, false);
      assert.equal(mem.state.orders.length, 0);

      // Importer preview still works while auto-import is disabled
      const previewRes = await callMcp({
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: { ...sampleBarfexpressOrder, mode: "preview" }
        }
      }, { token: importerToken });
      assert.equal(previewRes.body.result.structuredContent.status, "preview");
      assert.equal(previewRes.body.result.structuredContent.autoImportEnabled, false);
    });

    // Part B: With isolated BARFEXPRESS_AUTO_IMPORT_ENABLED=true
    await withEnv({ ...TEST_ENV, BARFEXPRESS_AUTO_IMPORT_ENABLED: "true" }, async () => {
      const importerToken = makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import" });
      const ownerToken = makeToken({ sub: "owner-user", scope: "feeding:read expenses:read orders:write" });

      // Parallel simultaneous commit for the same order -> writes ONCE
      const [r1, r2] = await Promise.all([
        callMcp({
          jsonrpc: "2.0",
          id: 34,
          method: "tools/call",
          params: { name: "record_expense_order", arguments: sampleBarfexpressOrder }
        }, { token: importerToken }),
        callMcp({
          jsonrpc: "2.0",
          id: 35,
          method: "tools/call",
          params: { name: "record_expense_order", arguments: sampleBarfexpressOrder }
        }, { token: importerToken })
      ]);
      const statuses = [r1.body.result.structuredContent.status, r2.body.result.structuredContent.status].sort();
      assert.deepEqual(statuses, ["created", "unchanged"]);
      assert.equal(mem.state.orders.length, 1);
      assert.equal(mem.state.orderItems.length, 2);

      // Repeat with paymentStatus upgrade (pending -> paid) updates status without creating duplicate
      const upgradeRes = await callMcp({
        jsonrpc: "2.0",
        id: 36,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            ...sampleBarfexpressOrder,
            paymentStatus: "paid",
            evidenceType: "payment_confirmation",
            sourceDigest: "sha256:synthetic-digest-0001-paid"
          }
        }
      }, { token: importerToken });
      assert.equal(upgradeRes.body.result.structuredContent.status, "updated_payment_status");
      assert.equal(upgradeRes.body.result.structuredContent.written, true);
      assert.equal(mem.state.orders.length, 1);
      assert.equal(mem.state.orders[0].payment_status, "paid");

      // Delivery-only / cancellation / sum mismatch -> needs_review, no write
      const deliveryOnly = await callMcp({
        jsonrpc: "2.0",
        id: 37,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            ...sampleBarfexpressOrder,
            orderNumber: "BE-2026-0002",
            evidenceType: "delivery_only",
            sourceDigest: "sha256:delivery-only"
          }
        }
      }, { token: importerToken });
      assert.equal(deliveryOnly.body.result.structuredContent.status, "needs_review");
      assert.equal(deliveryOnly.body.result.structuredContent.written, false);

      const sumMismatch = await callMcp({
        jsonrpc: "2.0",
        id: 38,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            ...sampleBarfexpressOrder,
            orderNumber: "BE-2026-0003",
            totalCents: 9999,
            sourceDigest: "sha256:mismatch"
          }
        }
      }, { token: importerToken });
      assert.equal(sumMismatch.body.result.structuredContent.status, "needs_review");
      assert.equal(sumMismatch.body.result.structuredContent.reasonCode, "total_mismatch");
      assert.equal(sumMismatch.body.result.structuredContent.written, false);

      // Conflict with existing manual legacy order on same date + same total (2026-03-10, 55.00 EUR)
      const manualConflict = await callMcp({
        jsonrpc: "2.0",
        id: 39,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-0004",
            orderDate: "2026-03-10",
            dateBasis: "order_date",
            currency: "EUR",
            paymentStatus: "pending",
            items: [{ name: "Rind", quantity: 1, weightGrams: 10000, lineTotalCents: 5000 }],
            discountCents: 0,
            deliveryCents: 500,
            totalCents: 5500,
            evidenceType: "order_confirmation",
            sourceDigest: "sha256:manual-conflict"
          }
        }
      }, { token: importerToken });
      assert.equal(manualConflict.body.result.structuredContent.status, "needs_review");
      assert.equal(manualConflict.body.result.structuredContent.reasonCode, "manual_order_conflict");
      assert.equal(mem.state.orders.length, 1);

      // Expense summary computes cent-exact totals across legacy + structured orders
      const summaryRes = await callMcp({
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "get_expense_summary",
          arguments: { from: "2026-02-01", to: "2026-03-31", groupBy: "month" }
        }
      }, { token: ownerToken });
      const summary = summaryRes.body.result.structuredContent;
      assert.equal(summary.status, "ok");
      assert.equal(summary.totals.orderCount, 2);
      assert.equal(summary.totals.totalCostCents, 9999); // 4499 + 5500
      assert.equal(summary.totals.confirmedPaidTotalCents, 4499);
      assert.equal(summary.totals.unconfirmedPaymentTotalCents, 5500);
      assert.equal(summary.totals.purchasedWeightGrams, 18000); // 8000 + 10000

      // Public GET /api/expenses returns ONLY legacy expenses (no structured order leak!)
      const publicGet = createMockResponse();
      await expensesHandler({ method: "GET", headers: {}, query: {} }, publicGet);
      assert.equal(publicGet.statusCode, 200);
      assert.equal(publicGet.body.orders.length, 1);
      assert.equal(publicGet.body.orders[0].id, "legacy-1");
      assert.ok(!JSON.stringify(publicGet.body).includes("BE-2026-0001"));

      // Authenticated GET /api/expenses returns merged legacy + structured orders
      const authGet = createMockResponse();
      await expensesHandler({
        method: "GET",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        query: {}
      }, authGet);
      assert.equal(authGet.statusCode, 200);
      assert.equal(authGet.body.orders.length, 2);

      // Authenticated DELETE cannot delete imported/structured order
      const deleteStructured = createMockResponse();
      await expensesHandler({
        method: "DELETE",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        query: { id: mem.state.orders[0].id }
      }, deleteStructured);
      assert.equal(deleteStructured.statusCode, 409);

      // Full backup export emits v5 with structuredOrders and dedup keys; v4 & v5 both parse cleanly
      const exportRes = createMockResponse();
      await weightsHandler({
        method: "GET",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        query: { export: "1" }
      }, exportRes);
      assert.equal(exportRes.statusCode, 200);
      const exported = JSON.parse(exportRes.body);
      assert.equal(exported.schemaVersion, 5);
      assert.equal(exported.structuredOrders.length, 1);
      assert.equal(exported.structuredOrders[0].orderNumber, "BE-2026-0001");
      assert.equal(exported.structuredOrders[0].sourceDigest, "sha256:synthetic-digest-0001-paid");

      const parsedV5 = backup.parseFullBackupPayload(exported);
      assert.equal(parsedV5.importHistoryRestored, true);
      assert.equal(parsedV5.structuredOrders.length, 1);

      const v4Payload = backup.buildFullBackupPayload({
        records: mem.state.records,
        profile: mem.state.profile,
        expenses: mem.state.expenses
      });
      assert.equal(v4Payload.schemaVersion, 4);
      const parsedV4 = backup.parseFullBackupPayload(v4Payload);
      assert.equal(parsedV4.importHistoryRestored, false);
      assert.equal(parsedV4.structuredOrders.length, 0);

      // Concurrent manual POST /api/expenses + MCP manual record_expense_order preserve both
      const manualExpenseRes = createMockResponse();
      const [_, mcpOrderRes] = await Promise.all([
        expensesHandler({
          method: "POST",
          headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
          body: {
            date: "2026-04-01",
            type: "Мясо",
            description: "Параллельная ручная покупка",
            kilograms: 5,
            pricePerKg: 6,
            deliveryCost: 0
          }
        }, manualExpenseRes),
        callMcp({
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: {
            name: "record_expense_order",
            arguments: {
              mode: "commit",
              source: "manual",
              operationId: "manual-order-op-1",
              merchant: "Local Butcher",
              orderDate: "2026-04-02",
              dateBasis: "manual",
              currency: "EUR",
              paymentStatus: "paid",
              items: [{ name: "Rind", quantity: 1, weightGrams: 4000, lineTotalCents: 2400 }],
              discountCents: 0,
              deliveryCents: 0,
              totalCents: 2400
            }
          }
        }, { token: ownerToken })
      ]);
      assert.equal(manualExpenseRes.statusCode, 200);
      assert.equal(mcpOrderRes.body.result.structuredContent.status, "created");
      assert.equal(mem.state.expenses.length, 2);
      assert.equal(mem.state.orders.length, 2);

      // read_barf_data paginates full archive across pages and reads history snapshots read-only
      const page1 = await callMcp({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "read_barf_data",
          arguments: { dataset: "expense_orders", limit: 2 }
        }
      }, { token: ownerToken });
      const p1 = page1.body.result.structuredContent;
      assert.equal(p1.items.length, 2);
      assert.ok(p1.nextCursor);

      const page2 = await callMcp({
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: {
          name: "read_barf_data",
          arguments: { dataset: "expense_orders", limit: 2, cursor: p1.nextCursor }
        }
      }, { token: ownerToken });
      const p2 = page2.body.result.structuredContent;
      assert.equal(p2.items.length, 2);
      assert.equal(p2.nextCursor, null);
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("review regressions: fail-closed MCP config, payment-only confirmation, v5 restore roundtrip, history pagination & expense snapshots, bidirectional dedup", async () => {
  // 1. Fail-closed on incomplete MCP config & strict importer scope isolation
  await withEnv({ ...TEST_ENV, MCP_OAUTH_ISSUER: undefined }, async () => {
    const res = await callMcp({ jsonrpc: "2.0", id: 100, method: "tools/list" }, { token: makeToken() });
    assert.equal(res.statusCode, 503);
  });
  await withEnv({ ...TEST_ENV, MCP_ALLOWED_SUBJECTS: undefined, MCP_IMPORTER_SUBJECTS: undefined, MCP_OWNER_SUBJECTS: undefined }, async () => {
    const res = await callMcp({ jsonrpc: "2.0", id: 101, method: "tools/list" }, { token: makeToken() });
    assert.equal(res.statusCode, 503);
  });
  await withEnv({ ...TEST_ENV, MCP_OWNER_SUBJECTS: undefined }, async () => {
    // Non-owner authorized subject carrying barfexpress:import -> 403
    const nonImporterWithImport = await callMcp(
      { jsonrpc: "2.0", id: 102, method: "tools/list" },
      { token: makeToken({ sub: "reader-user", scope: "feeding:read barfexpress:import" }) }
    );
    assert.equal(nonImporterWithImport.statusCode, 403);

    const importerWithInteractiveScope = await callMcp(
      { jsonrpc: "2.0", id: 103, method: "tools/list" },
      { token: makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import feeding:read" }) }
    );
    assert.equal(importerWithInteractiveScope.statusCode, 403);
  });

  // 2, 3, 4, 5 with isolated in-memory DB
  const oldBackups = Array.from({ length: 505 }, (_, i) => ({
    id: `snap-${String(i).padStart(4, "0")}`,
    created_at: new Date(Date.UTC(2025, 0, 1) + i * 3600_000).toISOString(),
    type: "snapshot",
    records: []
  }));
  const mem = createInMemoryDb({
    records: [{ id: "2026-07-01", date: "2026-07-01", weightKg: 7.2, meals: [{ slot: 1, grams: 180, skipped: false }], comment: "" }],
    backups: oldBackups
  });
  mem.state.expenseSnapshots.push({
    id: "exp-snap-1",
    created_at: "2026-06-01T12:00:00.000Z",
    orders: [{ id: "old-exp-1", date: "2026-05-15", type: "Мясо", description: "Snapshot order", kilograms: 4, pricePerKg: 5, deliveryCost: 0, totalCost: 20 }]
  });
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });

  db.setQueryImplementationForTests(mem.runSql);
  try {
    await withEnv({ ...TEST_ENV, BARFEXPRESS_AUTO_IMPORT_ENABLED: "true" }, async () => {
      const importerToken = makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import" });
      const ownerToken = makeToken({ sub: "owner-user", scope: "feeding:read expenses:read orders:write" });

      // 2a. order_confirmation with paymentStatus: "paid" MUST be rejected as unconfirmed_payment
      const unconfirmedPaid = await callMcp({
        jsonrpc: "2.0",
        id: 110,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-1001",
            orderDate: "2026-06-10",
            dateBasis: "order_date",
            currency: "EUR",
            paymentStatus: "paid",
            items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
            discountCents: 0,
            deliveryCents: 500,
            totalCents: 3500,
            evidenceType: "order_confirmation",
            sourceDigest: "sha256:unconfirmed-paid"
          }
        }
      }, { token: importerToken });
      assert.equal(unconfirmedPaid.body.result.structuredContent.status, "needs_review");
      assert.equal(unconfirmedPaid.body.result.structuredContent.reasonCode, "unconfirmed_payment");
      assert.equal(mem.state.orders.length, 0);

      // 2b. Create order as pending, then confirm payment WITHOUT line items (matching orderNumber + totalCents)
      const createdPending = await callMcp({
        jsonrpc: "2.0",
        id: 111,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-1001",
            orderDate: "2026-06-10",
            dateBasis: "order_date",
            currency: "EUR",
            paymentStatus: "pending",
            items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
            discountCents: 0,
            deliveryCents: 500,
            totalCents: 3500,
            evidenceType: "order_confirmation",
            sourceDigest: "sha256:order-1001"
          }
        }
      }, { token: importerToken });
      assert.equal(createdPending.body.result.structuredContent.status, "created");

      // Payment confirmation with wrong totalCents -> needs_review, no change
      const wrongTotalPayment = await callMcp({
        jsonrpc: "2.0",
        id: 112,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-1001",
            orderDate: "2026-06-11",
            dateBasis: "payment_date",
            currency: "EUR",
            paymentStatus: "paid",
            items: [],
            totalCents: 3600,
            evidenceType: "payment_confirmation",
            sourceDigest: "sha256:pay-wrong"
          }
        }
      }, { token: importerToken });
      assert.equal(wrongTotalPayment.body.result.structuredContent.status, "needs_review");
      assert.equal(wrongTotalPayment.body.result.structuredContent.reasonCode, "payment_amount_mismatch");
      assert.equal(mem.state.orders[0].payment_status, "pending");

      // Payment confirmation with matching orderNumber + totalCents and empty items -> updates ONLY status
      const okPayment = await callMcp({
        jsonrpc: "2.0",
        id: 113,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-1001",
            orderDate: "2026-06-11",
            dateBasis: "payment_date",
            currency: "EUR",
            paymentStatus: "paid",
            items: [],
            totalCents: 3500,
            evidenceType: "payment_confirmation",
            sourceDigest: "sha256:pay-ok"
          }
        }
      }, { token: importerToken });
      assert.equal(okPayment.body.result.structuredContent.status, "updated_payment_status");
      assert.equal(mem.state.orders[0].payment_status, "paid");
      assert.equal(mem.state.orderItems.length, 1);

      // 5a. Two distinct orders with DIFFERENT orderNumbers on same date & exact same price -> BOTH saved
      const secondDistinctOrder = await callMcp({
        jsonrpc: "2.0",
        id: 114,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-1002",
            orderDate: "2026-06-10",
            dateBasis: "order_date",
            currency: "EUR",
            paymentStatus: "pending",
            items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
            discountCents: 0,
            deliveryCents: 500,
            totalCents: 3500,
            evidenceType: "order_confirmation",
            sourceDigest: "sha256:order-1002"
          }
        }
      }, { token: importerToken });
      assert.equal(secondDistinctOrder.body.result.structuredContent.status, "created");
      assert.equal(mem.state.orders.length, 2);

      // 5b. Import -> Manual via POST /api/expenses with same date/amount/weight -> 409 conflict
      const manualDupRes = createMockResponse();
      await expensesHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: {
          date: "2026-06-10",
          type: "Мясо",
          description: "BARFEXPRESS",
          kilograms: 5,
          pricePerKg: 6,
          deliveryCost: 5
        }
      }, manualDupRes);
      assert.equal(manualDupRes.statusCode, 409);

      // 3. Full v5 export -> wipe DB -> restoreFullBackup -> dedup keys preserved!
      const exportRes = createMockResponse();
      await weightsHandler({
        method: "GET",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        query: { export: "1" }
      }, exportRes);
      const v5Backup = JSON.parse(exportRes.body);
      assert.equal(v5Backup.schemaVersion, 5);
      assert.equal(v5Backup.structuredOrders.length, 2);

      mem.state.records = [];
      mem.state.orders = [];
      mem.state.orderItems = [];
      const restoreRes = createMockResponse();
      await weightsHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: { action: "restoreFullBackup", backup: v5Backup }
      }, restoreRes);
      assert.equal(restoreRes.statusCode, 200);
      assert.equal(restoreRes.body.importHistoryRestored, true);
      assert.equal(mem.state.orders.length, 2);
      assert.equal(mem.state.orderItems.length, 2);

      // Re-importing BE-2026-1002 after v5 restore MUST be deduplicated (unchanged)
      const reimportAfterRestore = await callMcp({
        jsonrpc: "2.0",
        id: 115,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-1002",
            orderDate: "2026-06-10",
            dateBasis: "order_date",
            currency: "EUR",
            paymentStatus: "pending",
            items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
            discountCents: 0,
            deliveryCents: 500,
            totalCents: 3500,
            evidenceType: "order_confirmation",
            sourceDigest: "sha256:order-1002"
          }
        }
      }, { token: importerToken });
      assert.equal(reimportAfterRestore.body.result.structuredContent.status, "unchanged");

      // 4. History without 500-row truncation + expense snapshots + stable keyset pagination
      const histPage1 = await callMcp({
        jsonrpc: "2.0",
        id: 116,
        method: "tools/call",
        params: { name: "read_barf_data", arguments: { dataset: "history", limit: 2 } }
      }, { token: ownerToken });
      const hp1 = histPage1.body.result.structuredContent;
      assert.ok(hp1.bounds.totalCount > 505);

      // Insert a brand-new backup at the head between page 1 and page 2
      mem.state.backups.push({
        id: "snap-brand-new",
        created_at: "2026-12-31T23:59:59.000Z",
        type: "snapshot",
        records: []
      });

      const histPage2 = await callMcp({
        jsonrpc: "2.0",
        id: 117,
        method: "tools/call",
        params: { name: "read_barf_data", arguments: { dataset: "history", limit: 2, cursor: hp1.nextCursor } }
      }, { token: ownerToken });
      const hp2 = histPage2.body.result.structuredContent;
      const p1Ids = new Set(hp1.items.map((x) => x.id));
      for (const item of hp2.items) {
        assert.ok(!p1Ids.has(item.id), "Keyset pagination must not duplicate items when new rows arrive");
      }

      // Expense snapshot read-only lookup
      const expSnapRead = await callMcp({
        jsonrpc: "2.0",
        id: 118,
        method: "tools/call",
        params: { name: "read_barf_data", arguments: { dataset: "history", snapshotId: "db:expense_snapshot:exp-snap-1" } }
      }, { token: ownerToken });
      assert.equal(expSnapRead.body.result.structuredContent.items.length, 1);
      assert.equal(expSnapRead.body.result.structuredContent.items[0].source, "expense_snapshot_read_only");
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("full backup export fails closed on structured-order read errors and rejects incomplete payloads", async () => {
  const mem = createInMemoryDb();
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });

  db.setQueryImplementationForTests(async (text, params = []) => {
    if (/FROM porschik_orders/i.test(String(text))) {
      throw Object.assign(new Error("synthetic structured-order read failure"), { code: "XX000" });
    }
    return mem.runSql(text, params);
  });
  try {
    await withEnv(TEST_ENV, async () => {
      const exportRes = createMockResponse();
      await weightsHandler({
        method: "GET",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        query: { export: "1" }
      }, exportRes);

      assert.ok([500, 503].includes(exportRes.statusCode));
      assert.doesNotMatch(JSON.stringify(exportRes.body), /"schemaVersion"\s*:\s*5/);
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }

  for (const flags of [{ storageReady: false }, { restorable: false }]) {
    assert.throws(
      () => backup.parseFullBackupPayload({
        schemaVersion: 5,
        records: [],
        profile: {},
        expenses: [],
        structuredOrders: [],
        ...flags
      }),
      (error) => error.statusCode === 400
    );
  }
});

test("full backup restore invalidates stale MCP diary operation results", async () => {
  const mem = createInMemoryDb({
    records: [
      { id: "2026-07-01", date: "2026-07-01", weightKg: 7.8, meals: [], comment: "Before backup" }
    ]
  });
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });
  db.setQueryImplementationForTests(mem.runSql);

  try {
    await withEnv(TEST_ENV, async () => {
      const exportRes = createMockResponse();
      await weightsHandler({
        method: "GET",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        query: { export: "1" }
      }, exportRes);
      assert.equal(exportRes.statusCode, 200);
      const savedBackup = JSON.parse(exportRes.body);
      assert.equal(savedBackup.schemaVersion, 5);

      const token = makeToken({ sub: "owner-user", scope: "diary:write" });
      const operation = {
        mode: "commit",
        date: "2026-07-02",
        expectedRevision: "none",
        operationId: "diary-after-backup",
        weightKg: 8.1
      };
      const firstWrite = await callMcp({
        jsonrpc: "2.0",
        id: 130,
        method: "tools/call",
        params: { name: "write_diary_entry", arguments: operation }
      }, { token });
      assert.equal(firstWrite.body.result.structuredContent.status, "created");
      assert.equal(firstWrite.body.result.structuredContent.written, true);
      assert.ok(mem.state.mcpOperations.has(operation.operationId));

      const restoreRes = createMockResponse();
      await weightsHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: { action: "restoreFullBackup", backup: savedBackup }
      }, restoreRes);
      assert.equal(restoreRes.statusCode, 200);
      assert.equal(mem.state.mcpOperations.has(operation.operationId), false);
      assert.equal(mem.state.records.some((record) => record.date === operation.date), false);

      const retry = await callMcp({
        jsonrpc: "2.0",
        id: 131,
        method: "tools/call",
        params: { name: "write_diary_entry", arguments: operation }
      }, { token });
      const result = retry.body.result.structuredContent;
      assert.equal(result.status, "created");
      assert.equal(result.written, true);
      assert.notEqual(result.idempotentReplay, true);
      assert.ok(mem.state.records.some((record) => record.date === operation.date && record.weightKg === 8.1));
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("legacy diary restore clears stale MCP diary operation results", async () => {
  const savedRecords = [
    { id: "2026-07-01", date: "2026-07-01", weightKg: 7.8, meals: [], comment: "Restore point" }
  ];
  const mem = createInMemoryDb({
    records: savedRecords,
    backups: [{
      id: "legacy-restore-point",
      created_at: "2026-07-01T10:00:00.000Z",
      type: "snapshot",
      records: savedRecords
    }]
  });
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });
  db.setQueryImplementationForTests(mem.runSql);

  try {
    await withEnv(TEST_ENV, async () => {
      const token = makeToken({ sub: "owner-user", scope: "diary:write" });
      const operation = {
        mode: "commit",
        date: "2026-07-02",
        expectedRevision: "none",
        operationId: "diary-before-legacy-restore",
        meals: [{ slot: 1, grams: 200, skipped: false }]
      };
      const firstWrite = await callMcp({
        jsonrpc: "2.0",
        id: 132,
        method: "tools/call",
        params: { name: "write_diary_entry", arguments: operation }
      }, { token });
      assert.equal(firstWrite.body.result.structuredContent.status, "created");

      const restoreRes = createMockResponse();
      await weightsHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: { action: "restore", pathname: "db:backup:legacy-restore-point" }
      }, restoreRes);
      assert.equal(restoreRes.statusCode, 200);
      assert.equal(mem.state.mcpOperations.has(operation.operationId), false);
      assert.equal(mem.state.records.some((record) => record.date === operation.date), false);

      const retry = await callMcp({
        jsonrpc: "2.0",
        id: 133,
        method: "tools/call",
        params: { name: "write_diary_entry", arguments: operation }
      }, { token });
      assert.equal(retry.body.result.structuredContent.status, "created");
      assert.equal(retry.body.result.structuredContent.written, true);
      assert.ok(mem.state.records.some((record) => record.date === operation.date));
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("full backup restore serializes with diary writes and acquires advisory locks in numeric order", async () => {
  const restoredRecord = {
    id: "2026-07-10",
    date: "2026-07-10",
    weightKg: 7.9,
    meals: [],
    comment: "Restored"
  };
  const mem = createInMemoryDb({
    records: [{ id: "2026-07-01", date: "2026-07-01", weightKg: 7.8, meals: [], comment: "Before" }]
  });
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });

  const lockRequests = [];
  let releaseRestoreWrite;
  const restoreWriteEntered = new Promise((resolve) => {
    releaseRestoreWrite = resolve;
  });
  let restoreWriteDelayed = false;
  let restoreCommitted = false;
  let diaryOperationReadDuringRestore = false;
  db.setQueryImplementationForTests(async (text, params = []) => {
    const sql = String(text).replace(/\s+/g, " ").trim();
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
      lockRequests.push(Number(params[0]));
    }
    if (
      sql.startsWith("SELECT request_digest, result FROM porschik_mcp_operations")
      && params[0] === "diary-during-restore"
      && !restoreCommitted
    ) {
      diaryOperationReadDuringRestore = true;
    }
    if (
      sql.startsWith("INSERT INTO porschik_state (id, records, updated_at)")
      && !restoreWriteDelayed
      && JSON.parse(params[0]).some((record) => record.date === restoredRecord.date)
    ) {
      restoreWriteDelayed = true;
      releaseRestoreWrite();
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    if (sql === "COMMIT" && restoreWriteDelayed) restoreCommitted = true;
    return mem.runSql(text, params);
  });

  try {
    await withEnv(TEST_ENV, async () => {
      await db.withTransaction(async () => null, {
        lockKeys: [db.LOCK_KEYS.expenses, db.LOCK_KEYS.diary]
      });
      assert.deepEqual(lockRequests.splice(0), [db.LOCK_KEYS.diary, db.LOCK_KEYS.expenses]);

      const savedBackup = backup.buildFullBackupPayload({
        records: [restoredRecord],
        profile: mem.state.profile,
        expenses: [],
        structuredOrders: []
      }, { storageReady: true });
      const restoreRes = createMockResponse();
      const restorePromise = weightsHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: { action: "restoreFullBackup", backup: savedBackup }
      }, restoreRes);

      let timeoutId;
      const restoreWriteStarted = await Promise.race([
        restoreWriteEntered.then(() => true),
        new Promise((resolve) => {
          timeoutId = setTimeout(() => resolve(false), 1000);
        })
      ]);
      clearTimeout(timeoutId);
      assert.equal(restoreWriteStarted, true);
      assert.deepEqual(lockRequests, [db.LOCK_KEYS.diary, db.LOCK_KEYS.expenses]);

      let diaryCompleted = false;
      const diaryWritePromise = callMcp({
        jsonrpc: "2.0",
        id: 134,
        method: "tools/call",
        params: {
          name: "write_diary_entry",
          arguments: {
            mode: "commit",
            date: "2026-07-11",
            expectedRevision: "none",
            operationId: "diary-during-restore",
            meals: [{ slot: 1, grams: 205, skipped: false }]
          }
        }
      }, { token: makeToken({ sub: "owner-user", scope: "diary:write" }) })
        .then((result) => {
          diaryCompleted = true;
          return result;
        });

      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(diaryCompleted, false);
      assert.equal(diaryOperationReadDuringRestore, false);

      await restorePromise;
      assert.equal(restoreRes.statusCode, 200);
      restoreCommitted = true;
      const diaryRes = await diaryWritePromise;
      assert.equal(diaryRes.body.result.structuredContent.status, "created");
      assert.equal(diaryOperationReadDuringRestore, false);
      assert.ok(mem.state.records.some((record) => record.date === restoredRecord.date));
      assert.ok(mem.state.records.some((record) => record.date === "2026-07-11"));
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("v4 backup restore holds BARFEXPRESS imports until a v5 restore", async () => {
  const mem = createInMemoryDb();
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });
  db.setQueryImplementationForTests(mem.runSql);

  const order = {
    mode: "commit",
    source: "barfexpress_import",
    merchant: "BARFEXPRESS",
    orderNumber: "BE-2026-HOLD-1",
    orderDate: "2026-06-10",
    dateBasis: "order_date",
    currency: "EUR",
    paymentStatus: "pending",
    items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
    discountCents: 0,
    deliveryCents: 500,
    totalCents: 3500,
    evidenceType: "order_confirmation",
    sourceDigest: "sha256:hold-test"
  };

  try {
    await withEnv({ ...TEST_ENV, BARFEXPRESS_AUTO_IMPORT_ENABLED: "true" }, async () => {
      const importerToken = makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import" });
      const v4Backup = backup.buildFullBackupPayload({
        records: [],
        profile: mem.state.profile,
        expenses: []
      });
      const restoreV4Res = createMockResponse();
      await weightsHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: { action: "restoreFullBackup", backup: v4Backup }
      }, restoreV4Res);
      assert.equal(restoreV4Res.statusCode, 200);
      assert.equal(restoreV4Res.body.importHistoryRestored, false);
      assert.equal(mem.state.systemFlags.get("import_reconciliation_hold").active, true);

      const previewRes = await callMcp({
        jsonrpc: "2.0",
        id: 135,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: { ...order, mode: "preview" }
        }
      }, { token: importerToken });
      assert.equal(previewRes.body.result.structuredContent.reconciliationHoldActive, true);

      const heldRes = await callMcp({
        jsonrpc: "2.0",
        id: 136,
        method: "tools/call",
        params: { name: "record_expense_order", arguments: order }
      }, { token: importerToken });
      const heldResult = heldRes.body.result.structuredContent;
      assert.equal(heldResult.status, "needs_review");
      assert.equal(heldResult.reasonCode, "import_reconciliation_hold");
      assert.equal(heldResult.message, "BARFEXPRESS import is held pending reconciliation after v4 backup restore");
      assert.equal(heldResult.orderId, null);
      assert.equal(heldResult.orderKey, "BARFEXPRESS::BE-2026-HOLD-1");
      assert.equal(heldResult.written, false);
      assert.equal(mem.state.orders.length, 0);
      assert.ok(mem.state.audit.some((entry) => entry.event.reasonCode === "import_reconciliation_hold"));

      const v5Backup = backup.buildFullBackupPayload({
        records: [],
        profile: mem.state.profile,
        expenses: [],
        structuredOrders: []
      }, { storageReady: true });
      const restoreV5Res = createMockResponse();
      await weightsHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: { action: "restoreFullBackup", backup: v5Backup }
      }, restoreV5Res);
      assert.equal(restoreV5Res.statusCode, 200);
      assert.equal(restoreV5Res.body.importHistoryRestored, true);
      assert.equal(mem.state.systemFlags.has("import_reconciliation_hold"), false);

      const afterV5 = await callMcp({
        jsonrpc: "2.0",
        id: 137,
        method: "tools/call",
        params: { name: "record_expense_order", arguments: order }
      }, { token: importerToken });
      assert.equal(afterV5.body.result.structuredContent.status, "created");
      assert.equal(afterV5.body.result.structuredContent.written, true);
      assert.equal(mem.state.orders.length, 1);
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("BARFEXPRESS imports treat a missing system-flags table as an inactive hold", async () => {
  const mem = createInMemoryDb();
  db.setQueryImplementationForTests(async (text, params = []) => {
    if (/SELECT value FROM porschik_system_flags/i.test(String(text))) {
      throw Object.assign(new Error("relation porschik_system_flags does not exist"), { code: "42P01" });
    }
    return mem.runSql(text, params);
  });

  try {
    await withEnv({ ...TEST_ENV, BARFEXPRESS_AUTO_IMPORT_ENABLED: "true" }, async () => {
      const importerToken = makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import" });
      const response = await callMcp({
        jsonrpc: "2.0",
        id: 143,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: {
            mode: "commit",
            source: "barfexpress_import",
            merchant: "BARFEXPRESS",
            orderNumber: "BE-2026-NO-FLAGS",
            orderDate: "2026-06-10",
            dateBasis: "order_date",
            currency: "EUR",
            paymentStatus: "pending",
            items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
            discountCents: 0,
            deliveryCents: 500,
            totalCents: 3500,
            evidenceType: "order_confirmation",
            sourceDigest: "sha256:no-system-flags"
          }
        }
      }, { token: importerToken });

      assert.equal(response.body.result.structuredContent.status, "created");
      assert.equal(mem.state.orders.length, 1);
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("legacy order conflicts span long date gaps while distinct explicit numbers stay separate", async () => {
  const mem = createInMemoryDb({
    expenses: [{
      id: "numbered-legacy",
      date: "2026-01-01",
      type: "Мясо",
      description: "BARFEXPRESS #BE-2026-0002",
      kilograms: 5,
      pricePerKg: 6,
      deliveryCost: 5,
      totalCost: 35
    }]
  });
  const adminTokenHash = crypto.createHash("sha256").update("admin-cookie-secret").digest("hex");
  mem.state.sessions.push({ token_hash: adminTokenHash, email: "owner@example.test" });
  db.setQueryImplementationForTests(mem.runSql);

  const makeImportOrder = (orderNumber, orderDate) => ({
    mode: "commit",
    source: "barfexpress_import",
    merchant: "BARFEXPRESS",
    orderNumber,
    orderDate,
    dateBasis: "order_date",
    currency: "EUR",
    paymentStatus: "pending",
    items: [{ name: "Rind", quantity: 1, weightGrams: 5000, lineTotalCents: 3000 }],
    discountCents: 0,
    deliveryCents: 500,
    totalCents: 3500,
    evidenceType: "order_confirmation",
    sourceDigest: `sha256:${orderNumber}`
  });

  try {
    await withEnv({ ...TEST_ENV, BARFEXPRESS_AUTO_IMPORT_ENABLED: "true" }, async () => {
      const importerToken = makeToken({ sub: "barfexpress-importer", scope: "barfexpress:import" });

      const firstOrder = await callMcp({
        jsonrpc: "2.0",
        id: 138,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: makeImportOrder("BE-2026-0001", "2026-01-11")
        }
      }, { token: importerToken });
      assert.equal(firstOrder.body.result.structuredContent.status, "created");

      const secondOrder = await callMcp({
        jsonrpc: "2.0",
        id: 139,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: makeImportOrder("BE-2026-0003", "2026-01-11")
        }
      }, { token: importerToken });
      assert.equal(secondOrder.body.result.structuredContent.status, "created");
      assert.equal(mem.state.orders.length, 2);
      assert.deepEqual(
        mem.state.orders.map((order) => order.order_number).sort(),
        ["BE-2026-0001", "BE-2026-0003"]
      );

      mem.state.expenses.push({
        id: "ambiguous-legacy",
        date: "2026-01-01",
        type: "Мясо",
        description: "BARFEXPRESS",
        kilograms: 5,
        pricePerKg: 6,
        deliveryCost: 5,
        totalCost: 35
      });
      const ambiguousImport = await callMcp({
        jsonrpc: "2.0",
        id: 140,
        method: "tools/call",
        params: {
          name: "record_expense_order",
          arguments: makeImportOrder("BE-2026-0004", "2026-01-11")
        }
      }, { token: importerToken });
      const ambiguousResult = ambiguousImport.body.result.structuredContent;
      assert.equal(ambiguousResult.status, "needs_review");
      assert.equal(ambiguousResult.reasonCode, "manual_order_conflict");
      assert.equal(ambiguousResult.written, false);

      const manualConflictRes = createMockResponse();
      await expensesHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: {
          date: "2026-01-21",
          type: "Мясо",
          description: "BARFEXPRESS",
          kilograms: 5,
          pricePerKg: 6,
          deliveryCost: 5
        }
      }, manualConflictRes);
      assert.equal(manualConflictRes.statusCode, 409);

      const distinctManualRes = createMockResponse();
      await expensesHandler({
        method: "POST",
        headers: { cookie: `${auth.REMEMBER_COOKIE_NAME}=admin-cookie-secret` },
        body: {
          date: "2026-01-21",
          type: "Мясо",
          description: "BARFEXPRESS #BE-2026-0009",
          kilograms: 5,
          pricePerKg: 6,
          deliveryCost: 5
        }
      }, distinctManualRes);
      assert.equal(distinctManualRes.statusCode, 200);
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});

test("read_barf_data redacts import identifiers from non-owner expense readers", async () => {
  const mem = createInMemoryDb({
    orders: [{
      id: "private-import-order",
      source: "barfexpress_import",
      merchant: "BARFEXPRESS",
      merchant_normalized: "BARFEXPRESS",
      order_number: "BE-2026-9001",
      order_number_normalized: "BE-2026-9001",
      order_key: "BARFEXPRESS::BE-2026-9001",
      order_date: "2026-06-10",
      date_basis: "order_date",
      currency: "EUR",
      payment_status: "pending",
      subtotal_cents: 3000,
      discount_cents: 0,
      delivery_cents: 500,
      total_cents: 3500,
      total_weight_grams: 5000,
      category: "BARF",
      description: "",
      evidence_type: "order_confirmation",
      source_digest: "sha256:owner-only",
      operation_id: "private-operation-id",
      revision: 1,
      created_at: "2026-06-10T12:00:00.000Z",
      updated_at: "2026-06-10T12:00:00.000Z"
    }],
    orderItems: [{
      id: "private-import-item",
      order_id: "private-import-order",
      line_index: 0,
      name: "Rind",
      quantity: 1,
      weight_grams: 5000,
      line_total_cents: 3000
    }]
  });
  db.setQueryImplementationForTests(mem.runSql);

  try {
    await withEnv({
      ...TEST_ENV,
      MCP_OWNER_SUBJECTS: "owner-user",
      MCP_ALLOWED_SUBJECTS: "reader-user"
    }, async () => {
      const readData = async (token, id) => {
        const response = await callMcp({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "read_barf_data",
            arguments: { dataset: "expense_orders" }
          }
        }, { token });
        assert.equal(response.statusCode, 200);
        return response.body.result.structuredContent.items[0];
      };

      const readerOrder = await readData(
        makeToken({ sub: "reader-user", scope: "expenses:read" }),
        141
      );
      assert.equal(readerOrder.orderNumber, "BE-2026-9001");
      assert.equal(readerOrder.merchant, "BARFEXPRESS");
      assert.equal(readerOrder.orderDate, "2026-06-10");
      assert.equal(readerOrder.paymentStatus, "pending");
      assert.equal(readerOrder.items[0].name, "Rind");
      assert.equal("evidenceType" in readerOrder, false);
      assert.equal("sourceDigest" in readerOrder, false);
      assert.equal("operationId" in readerOrder, false);

      const ownerOrder = await readData(
        makeToken({ sub: "owner-user", scope: "expenses:read" }),
        142
      );
      assert.equal(ownerOrder.evidenceType, "order_confirmation");
      assert.equal(ownerOrder.sourceDigest, "sha256:owner-only");
      assert.equal(ownerOrder.operationId, "private-operation-id");
    });
  } finally {
    db.setQueryImplementationForTests(null);
  }
});
