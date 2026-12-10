const { createHash, createHmac, createPublicKey, timingSafeEqual, verify } = require("crypto");

const MCP_SCOPES = Object.freeze([
  "feeding:read",
  "expenses:read",
  "diary:write",
  "orders:write",
  "barfexpress:import"
]);

const VALID_SCOPE_SET = new Set(MCP_SCOPES);
const USERINFO_CACHE_TTL_MS = 300_000;
const USERINFO_TIMEOUT_MS = 4_000;
const USERINFO_CACHE_MAX_ENTRIES = 1_000;

let customVerifierForTests = null;
let jwksCache = { url: "", keys: [], fetchedAt: 0 };
const userinfoCache = new Map();

class McpAuthError extends Error {
  constructor(reason, statusCode = 401, oauthError = "invalid_token", message = "Invalid access token") {
    super(message);
    this.name = "McpAuthError";
    this.reason = reason;
    this.statusCode = statusCode;
    this.oauthError = oauthError;
  }
}

function base64UrlDecodeToBuffer(segment) {
  const normalized = String(segment || "").replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

function parseJsonSegment(segment) {
  return JSON.parse(base64UrlDecodeToBuffer(segment).toString("utf8"));
}

function splitCsv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeIssuer(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function normalizeResourceUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.endsWith("/") && parsed.pathname.length > 1
      ? parsed.pathname.slice(0, -1)
      : parsed.pathname;
    return `${parsed.origin}${pathname}`;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function requestOrigin(request) {
  const proto = String(request?.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = String(request?.headers?.["x-forwarded-host"] || request?.headers?.host || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}

function getExpectedResourceUrl(request) {
  const configured = normalizeResourceUrl(process.env.MCP_RESOURCE_URL || process.env.MCP_OAUTH_AUDIENCE);
  if (configured) return configured;
  const origin = requestOrigin(request);
  return origin ? normalizeResourceUrl(`${origin}/api/mcp`) : "";
}

function getProtectedResourceMetadataUrl(request) {
  const configured = String(process.env.MCP_RESOURCE_METADATA_URL || "").trim();
  if (configured) return configured;
  const resource = getExpectedResourceUrl(request);
  if (!resource) return "";
  try {
    const parsed = new URL(resource);
    const suffix = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.origin}/.well-known/oauth-protected-resource${suffix}`;
  } catch {
    return "";
  }
}

function buildProtectedResourceMetadata(request) {
  const resource = getExpectedResourceUrl(request);
  const authServers = splitCsv(process.env.MCP_OAUTH_AUTHORIZATION_SERVERS);
  if (!authServers.length && process.env.MCP_OAUTH_ISSUER) {
    authServers.push(String(process.env.MCP_OAUTH_ISSUER).trim());
  }
  return {
    resource,
    authorization_servers: authServers,
    scopes_supported: ["openid", "email", ...MCP_SCOPES],
    bearer_methods_supported: ["header"]
  };
}

function formatWwwAuthenticate({ error, errorDescription = "", scope = "", resourceMetadataUrl = "" }) {
  const parts = [];
  if (error) parts.push(`error="${String(error).replace(/"/g, "'")}"`);
  if (errorDescription) parts.push(`error_description="${String(errorDescription).replace(/"/g, "'")}"`);
  if (scope) parts.push(`scope="${String(scope).replace(/"/g, "'")}"`);
  if (resourceMetadataUrl) parts.push(`resource_metadata="${String(resourceMetadataUrl).replace(/"/g, "'")}"`);
  return `Bearer ${parts.join(", ")}`;
}

function extractTokenScopes(claims) {
  const raw = [];
  for (const value of [claims?.scope, claims?.scopes, claims?.scp]) {
    if (typeof value === "string") raw.push(...value.split(/\s+/));
    else if (Array.isArray(value)) raw.push(...value);
  }
  return new Set(raw.map((item) => String(item || "").trim()).filter(Boolean));
}

function extractScopes(claims) {
  return [...extractTokenScopes(claims)].filter((scope) => VALID_SCOPE_SET.has(scope));
}

function extractEmailClaim(claims) {
  const normalizeVerifiedEmail = (value, verified) => {
    if (verified === false || typeof value !== "string") return null;
    const email = value.trim().toLowerCase();
    return email && email.includes("@") ? email : null;
  };

  const standardEmail = normalizeVerifiedEmail(claims?.email, claims?.email_verified);
  if (standardEmail) return standardEmail;

  for (const [key, value] of Object.entries(claims || {})) {
    if (!key.endsWith("/email")) continue;
    const verifiedClaim = `${key.slice(0, -"/email".length)}/email_verified`;
    const email = normalizeVerifiedEmail(value, claims[verifiedClaim]);
    if (email) return email;
  }
  return null;
}

function extractAudiences(claims) {
  const aud = claims?.aud;
  const values = [];
  if (typeof aud === "string") values.push(aud);
  else if (Array.isArray(aud)) values.push(...aud.map(String));
  if (typeof claims?.resource === "string") values.push(claims.resource);
  return values.map(normalizeResourceUrl).filter(Boolean);
}

function audienceIncludesUrl(claims, expectedUrl) {
  const aud = claims?.aud;
  const values = typeof aud === "string" ? [aud] : (Array.isArray(aud) ? aud : []);
  const expected = normalizeResourceUrl(expectedUrl);
  return values.some((value) => normalizeResourceUrl(value) === expected);
}

function logRejectedAuth(error, claims) {
  if (!(error instanceof McpAuthError) || ![401, 403].includes(error.statusCode)) return;
  try {
    console.warn("[mcp-auth] rejected", JSON.stringify({
      status: error.statusCode,
      code: error.oauthError,
      reason: error.reason,
      hasSub: typeof claims?.sub === "string" && Boolean(claims.sub.trim()),
      hasEmail: Boolean(extractEmailClaim(claims)),
      scopes: extractScopes(claims),
      hasAud: extractAudiences(claims).length > 0
    }));
  } catch {
    // Diagnostics must never change the authentication result.
  }
}

async function fetchUserinfoEmail(token, claims, expectedIssuer) {
  const issuerBase = expectedIssuer.endsWith("/") ? expectedIssuer : `${expectedIssuer}/`;
  const userinfoUrl = new URL("userinfo", issuerBase).toString();
  const hasOpenIdScope = extractTokenScopes(claims).has("openid");
  if (!hasOpenIdScope && !audienceIncludesUrl(claims, userinfoUrl)) {
    throw new McpAuthError("userinfo_not_authorized");
  }

  const tokenHash = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  const cached = userinfoCache.get(tokenHash);
  if (cached?.expiresAt > now) {
    userinfoCache.delete(tokenHash);
    userinfoCache.set(tokenHash, cached);
    return cached.email;
  }
  if (cached) userinfoCache.delete(tokenHash);

  let response;
  try {
    response = await fetch(userinfoUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json"
      },
      redirect: "error",
      signal: AbortSignal.timeout(USERINFO_TIMEOUT_MS)
    });
  } catch {
    throw new McpAuthError("userinfo_request_failed");
  }

  if (!response?.ok) {
    throw new McpAuthError("userinfo_request_failed");
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new McpAuthError("userinfo_invalid_response");
  }

  if (
    !body
    || typeof body !== "object"
    || Array.isArray(body)
    || body.sub !== claims?.sub
    || body.email_verified !== true
    || typeof body.email !== "string"
    || !body.email.trim().includes("@")
  ) {
    throw new McpAuthError("userinfo_identity_mismatch");
  }

  const email = body.email.trim().toLowerCase();
  const expiresAt = Number(claims?.exp) * 1000;
  const ttl = Math.min(USERINFO_CACHE_TTL_MS, Math.max(0, expiresAt - Date.now()));
  if (ttl > 0) {
    const cacheNow = Date.now();
    for (const [key, value] of userinfoCache) {
      if (value.expiresAt <= cacheNow) userinfoCache.delete(key);
    }
    if (userinfoCache.size >= USERINFO_CACHE_MAX_ENTRIES) {
      const oldestKey = userinfoCache.keys().next().value;
      if (oldestKey !== undefined) userinfoCache.delete(oldestKey);
    }
    userinfoCache.set(tokenHash, { email, expiresAt: cacheNow + ttl });
  }
  return email;
}

async function fetchJwksKeys(jwksUri, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && jwksCache.url === jwksUri && jwksCache.keys.length && now - jwksCache.fetchedAt < 300_000) {
    return jwksCache.keys;
  }
  const response = await fetch(jwksUri);
  if (!response.ok) {
    throw new Error("Unable to fetch JWKS");
  }
  const body = await response.json();
  const keys = Array.isArray(body?.keys) ? body.keys : [];
  jwksCache = { url: jwksUri, keys, fetchedAt: now };
  return keys;
}

function verifySignatureWithKey(alg, signingInput, signatureBuffer, keyObject) {
  if (alg === "RS256") {
    return verify("sha256", Buffer.from(signingInput), keyObject, signatureBuffer);
  }
  if (alg === "ES256") {
    return verify("sha256", Buffer.from(signingInput), { key: keyObject, dsaEncoding: "ieee-p1363" }, signatureBuffer);
  }
  if (alg === "EdDSA") {
    return verify(null, Buffer.from(signingInput), keyObject, signatureBuffer);
  }
  return false;
}

async function verifyJwtToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new Error("Malformed bearer token");
  }
  const [headerSeg, payloadSeg, signatureSeg] = parts;
  let header;
  let claims;
  try {
    header = parseJsonSegment(headerSeg);
    claims = parseJsonSegment(payloadSeg);
  } catch {
    throw new Error("Malformed JWT segments");
  }

  const alg = String(header?.alg || "");
  if (!["HS256", "RS256", "ES256", "EdDSA"].includes(alg)) {
    throw new Error("Unsupported JWT algorithm");
  }

  const signingInput = `${headerSeg}.${payloadSeg}`;
  const signatureBuffer = base64UrlDecodeToBuffer(signatureSeg);
  let signatureValid = false;

  if (alg === "HS256") {
    const secret = process.env.MCP_OAUTH_HS256_SECRET || "";
    if (!secret) throw new Error("HS256 verifier is not configured");
    const expected = createHmac("sha256", secret).update(signingInput).digest();
    signatureValid = expected.length === signatureBuffer.length && timingSafeEqual(expected, signatureBuffer);
  } else if (process.env.MCP_OAUTH_PUBLIC_KEY_PEM) {
    const keyObject = createPublicKey(process.env.MCP_OAUTH_PUBLIC_KEY_PEM);
    signatureValid = verifySignatureWithKey(alg, signingInput, signatureBuffer, keyObject);
  } else if (process.env.MCP_OAUTH_JWKS_URI) {
    let keys = await fetchJwksKeys(process.env.MCP_OAUTH_JWKS_URI, false);
    let candidate = header.kid ? keys.find((item) => item.kid === header.kid) : keys[0];
    if (!candidate && header.kid) {
      keys = await fetchJwksKeys(process.env.MCP_OAUTH_JWKS_URI, true);
      candidate = keys.find((item) => item.kid === header.kid);
    }
    if (!candidate) throw new Error("Signing key not found in JWKS");
    const keyObject = createPublicKey({ key: candidate, format: "jwk" });
    signatureValid = verifySignatureWithKey(alg, signingInput, signatureBuffer, keyObject);
  } else {
    throw new Error("OAuth token verifier is not configured");
  }

  if (!signatureValid) {
    throw new Error("Invalid token signature");
  }

  return claims;
}

async function introspectToken(token) {
  const url = String(process.env.MCP_OAUTH_INTROSPECTION_URL || "").trim();
  if (!url) throw new Error("Introspection is not configured");
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  if (process.env.MCP_OAUTH_INTROSPECTION_AUTH) {
    headers.Authorization = process.env.MCP_OAUTH_INTROSPECTION_AUTH;
  }
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: new URLSearchParams({ token }).toString()
  });
  if (!response.ok) {
    throw new Error("Token introspection failed");
  }
  const body = await response.json();
  if (!body || body.active !== true) {
    throw new Error("Token is not active");
  }
  return body;
}

function checkMcpAuthConfiguration(request) {
  if (customVerifierForTests) return { ok: true };
  const issuer = String(process.env.MCP_OAUTH_ISSUER || "").trim();
  const hasVerifier = Boolean(
    process.env.MCP_OAUTH_JWKS_URI
    || process.env.MCP_OAUTH_PUBLIC_KEY_PEM
    || process.env.MCP_OAUTH_INTROSPECTION_URL
    || process.env.MCP_OAUTH_HS256_SECRET
  );
  const hasAllowlist = splitCsv(process.env.MCP_OWNER_SUBJECTS).length > 0
    || splitCsv(process.env.MCP_ALLOWED_SUBJECTS).length > 0
    || splitCsv(process.env.MCP_IMPORTER_SUBJECTS).length > 0;
  const expectedResource = getExpectedResourceUrl(request);

  if (!issuer || !hasVerifier || !hasAllowlist || !expectedResource) {
    return {
      ok: false,
      statusCode: 503,
      error: "service_unavailable",
      errorDescription: "MCP OAuth configuration is incomplete"
    };
  }
  return { ok: true };
}

async function validateClaimsAndBuildAuthInfo(claims, request, token, allowUserinfo) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const exp = claims?.exp;
  if (
    typeof exp !== "number"
    || !Number.isFinite(exp)
    || exp < nowSeconds - 60
  ) {
    throw new McpAuthError("invalid_expiration", 401, "invalid_token", "Token is expired or missing exp");
  }
  if (claims?.nbf !== undefined) {
    const nbf = claims.nbf;
    if (typeof nbf !== "number" || !Number.isFinite(nbf) || nbf > nowSeconds + 60) {
      throw new McpAuthError("not_yet_valid", 401, "invalid_token", "Token is not yet valid");
    }
  }

  const expectedIssuer = String(process.env.MCP_OAUTH_ISSUER || "").trim();
  if (!expectedIssuer || normalizeIssuer(claims?.iss) !== normalizeIssuer(expectedIssuer)) {
    throw new McpAuthError("issuer_mismatch", 401, "invalid_token", "Invalid or unconfigured token issuer");
  }

  const expectedResource = getExpectedResourceUrl(request);
  const audiences = extractAudiences(claims);
  if (!expectedResource || !audiences.includes(expectedResource)) {
    throw new McpAuthError("resource_audience_mismatch", 401, "invalid_token", "Token audience does not match MCP resource");
  }

  const subject = String(claims?.sub || "").trim();
  let email = extractEmailClaim(claims);

  const ownerSubjects = splitCsv(process.env.MCP_OWNER_SUBJECTS).map((item) => item.toLowerCase());
  const importerSubjects = splitCsv(process.env.MCP_IMPORTER_SUBJECTS).map((item) => item.toLowerCase());
  const allowedSubjects = splitCsv(process.env.MCP_ALLOWED_SUBJECTS).map((item) => item.toLowerCase());
  const allAllowlistSubjects = [...ownerSubjects, ...importerSubjects, ...allowedSubjects];
  const subjectIsDirectlyAllowed = Boolean(subject) && allAllowlistSubjects.includes(subject.toLowerCase());

  if (
    allowUserinfo
    && subject
    && !subjectIsDirectlyAllowed
    && !email
    && allAllowlistSubjects.some((identifier) => identifier.includes("@"))
  ) {
    email = await fetchUserinfoEmail(token, claims, expectedIssuer);
  }

  if (!subject && !email) {
    throw new McpAuthError("missing_subject_identity");
  }

  const identifiers = [subject.toLowerCase(), email].filter(Boolean);
  const isOwner = ownerSubjects.length ? identifiers.some((id) => ownerSubjects.includes(id)) : false;
  const isImporter = importerSubjects.length ? identifiers.some((id) => importerSubjects.includes(id)) : false;
  const isAllowed = allowedSubjects.length ? identifiers.some((id) => allowedSubjects.includes(id)) : false;

  const hasAllowlist = ownerSubjects.length > 0 || importerSubjects.length > 0 || allowedSubjects.length > 0;
  if (!hasAllowlist || (!isOwner && !isImporter && !isAllowed)) {
    throw new McpAuthError("identity_not_allowed", 401, "invalid_token", "Caller identity is not allowed");
  }

  const scopes = extractScopes(claims);
  if (isImporter) {
    const disallowed = scopes.filter((scope) => scope !== "barfexpress:import");
    if (disallowed.length > 0 || !scopes.includes("barfexpress:import")) {
      throw new McpAuthError(
        "importer_scope_restriction",
        403,
        "insufficient_scope",
        "Importer identity is restricted exclusively to barfexpress:import scope"
      );
    }
  } else if (!isOwner && scopes.includes("barfexpress:import")) {
    throw new McpAuthError(
      "import_scope_restriction",
      403,
      "insufficient_scope",
      "Scope barfexpress:import is restricted to owner and importer identities"
    );
  }

  const role = isImporter
    ? "barfexpress_importer"
    : (isOwner ? "owner" : "authorized");

  return {
    subject: subject || email,
    email: email || null,
    clientId: String(claims?.client_id || claims?.azp || subject || email),
    role,
    scopes,
    expiresAt: exp,
    resource: expectedResource || audiences[0] || ""
  };
}

async function authenticateMcpRequest(request) {
  const resourceMetadataUrl = getProtectedResourceMetadataUrl(request);
  const configCheck = checkMcpAuthConfiguration(request);
  if (!configCheck.ok) {
    return {
      ok: false,
      statusCode: configCheck.statusCode,
      error: configCheck.error,
      errorDescription: configCheck.errorDescription,
      wwwAuthenticate: ""
    };
  }
  const authHeader = String(request?.headers?.authorization || request?.headers?.Authorization || "").trim();
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
  if (!match) {
    const error = new McpAuthError(
      "bearer_token_required",
      401,
      "invalid_token",
      "Bearer access token is required"
    );
    logRejectedAuth(error, null);
    return {
      ok: false,
      statusCode: error.statusCode,
      error: error.oauthError,
      errorDescription: error.message,
      wwwAuthenticate: formatWwwAuthenticate({
        error: error.oauthError,
        errorDescription: error.message,
        resourceMetadataUrl
      })
    };
  }

  const token = match[1];
  let claims = null;
  let allowUserinfo = false;
  try {
    if (customVerifierForTests) {
      claims = await customVerifierForTests(token, request);
    } else if (process.env.MCP_OAUTH_INTROSPECTION_URL) {
      claims = await introspectToken(token);
    } else {
      claims = await verifyJwtToken(token);
      allowUserinfo = true;
    }
    const authInfo = await validateClaimsAndBuildAuthInfo(claims, request, token, allowUserinfo);
    return { ok: true, authInfo, resourceMetadataUrl };
  } catch (error) {
    const authError = error instanceof McpAuthError
      ? error
      : new McpAuthError("token_verification_failed");
    logRejectedAuth(authError, claims);
    return {
      ok: false,
      statusCode: authError.statusCode,
      error: authError.oauthError,
      errorDescription: authError.message,
      wwwAuthenticate: formatWwwAuthenticate({
        error: authError.oauthError,
        errorDescription: authError.message,
        resourceMetadataUrl
      })
    };
  }
}

function requireAnyScope(authInfo, requiredScopes, resourceMetadataUrl = "") {
  const scopes = Array.isArray(authInfo?.scopes) ? authInfo.scopes : [];
  const list = Array.isArray(requiredScopes) ? requiredScopes : [requiredScopes];
  if (list.some((scope) => scopes.includes(scope))) {
    return { ok: true };
  }
  const scopeHeader = list.join(" ");
  return {
    ok: false,
    statusCode: 403,
    error: "insufficient_scope",
    errorDescription: `Required scope: ${list.join(" or ")}`,
    requiredScopes: list,
    wwwAuthenticate: formatWwwAuthenticate({
      error: "insufficient_scope",
      errorDescription: `Required scope: ${list.join(" or ")}`,
      scope: scopeHeader,
      resourceMetadataUrl
    })
  };
}

function setTokenVerifierForTests(verifier) {
  customVerifierForTests = verifier;
}

function resetMcpAuthForTests() {
  customVerifierForTests = null;
  jwksCache = { url: "", keys: [], fetchedAt: 0 };
  clearUserinfoCacheForTests();
}

function clearUserinfoCacheForTests() {
  userinfoCache.clear();
}

module.exports = {
  MCP_SCOPES,
  authenticateMcpRequest,
  buildProtectedResourceMetadata,
  clearUserinfoCacheForTests,
  formatWwwAuthenticate,
  getExpectedResourceUrl,
  getProtectedResourceMetadataUrl,
  requireAnyScope,
  resetMcpAuthForTests,
  setTokenVerifierForTests
};
