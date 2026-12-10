const { buildProtectedResourceMetadata } = require("./_mcp_auth");

function setCorsHeaders(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Accept, Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id"
  );
  response.setHeader("Access-Control-Expose-Headers", "MCP-Protocol-Version, WWW-Authenticate");
  response.setHeader("Vary", "Origin");
}

module.exports = function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  setCorsHeaders(response);
  if (request.method === "OPTIONS") {
    response.status(204).end();
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD, OPTIONS");
    response.status(405).json({ error: "Method not allowed" });
    return;
  }
  response.status(200).json(buildProtectedResourceMetadata(request));
};
