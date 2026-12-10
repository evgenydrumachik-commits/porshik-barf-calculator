const { buildProtectedResourceMetadata } = require("./_mcp_auth");

module.exports = function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    response.status(405).json({ error: "Method not allowed" });
    return;
  }
  response.status(200).json(buildProtectedResourceMetadata(request));
};
