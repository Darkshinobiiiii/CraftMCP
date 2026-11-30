const SESSION_HEADER = "mcp-session-id";
const STALE_SESSION_PATTERNS = [
  "unknown or expired mcp session",
  "expired mcp session",
  "invalid mcp session",
  "unknown mcp session",
  "invalid session",
  "session expired",
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }

    if (!env.BRIDGE_ACCESS_KEY || !env.CRAFTMCP_TOKEN || !env.UPSTREAM_MCP_URL) {
      return new Response("Gateway is not configured", { status: 500 });
    }

    const auth = request.headers.get("authorization") || "";
    const bridgeKey = request.headers.get("x-bridge-key") || "";
    const expectedBearer = `Bearer ${env.BRIDGE_ACCESS_KEY}`;
    if (auth !== expectedBearer && bridgeKey !== env.BRIDGE_ACCESS_KEY) {
      return new Response("Unauthorized", { status: 401 });
    }

    const id = env.MCP_SESSION.idFromName("craftmcp-session-gateway");
    const stub = env.MCP_SESSION.get(id);
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("x-bridge-key");
    headers.set("x-gateway-upstream-url", env.UPSTREAM_MCP_URL);
    headers.set("x-gateway-craft-token", env.CRAFTMCP_TOKEN);

    // The Durable Object keeps and repairs CraftMCP session state.
    return stub.fetch(new Request(request, { headers }));
  },
};

export class McpSessionGateway {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    const upstreamUrl = request.headers.get("x-gateway-upstream-url");
    const craftToken = request.headers.get("x-gateway-craft-token");
    if (!upstreamUrl || !craftToken) return new Response("Missing gateway configuration", { status: 500 });

    const cleanHeaders = new Headers(request.headers);
    cleanHeaders.delete("x-gateway-upstream-url");
    cleanHeaders.delete("x-gateway-craft-token");
    cleanHeaders.delete("authorization");
    cleanHeaders.delete("x-bridge-key");

    const method = request.method.toUpperCase();
    if (method !== "POST") {
      return this.forward(upstreamUrl, craftToken, cleanHeaders, method, null);
    }

    let bodyText;
    try {
      bodyText = await request.text();
    } catch {
      return new Response("Unable to read request", { status: 400 });
    }

    let rpc;
    try {
      rpc = JSON.parse(bodyText);
    } catch {
      return this.forward(upstreamUrl, craftToken, cleanHeaders, method, bodyText);
    }

    // Serializing session mutations avoids two simultaneous expired-session repairs.
    const operation = () => this.handleRpc(upstreamUrl, craftToken, cleanHeaders, bodyText, rpc);
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async handleRpc(upstreamUrl, craftToken, headers, bodyText, rpc) {
    if (Array.isArray(rpc)) {
      return this.forward(upstreamUrl, craftToken, headers, "POST", bodyText);
    }

    if (rpc?.method === "initialize") {
      const response = await this.forward(upstreamUrl, craftToken, headers, "POST", bodyText);
      if (response.ok) {
        const sid = response.headers.get(SESSION_HEADER);
        if (sid && rpc.params) {
          await this.state.storage.put(`session:${sid}`, {
            initializeParams: rpc.params,
            protocolVersion: rpc.params.protocolVersion || response.headers.get("mcp-protocol-version"),
          });
        }
      }
      return response;
    }

    const sessionId = headers.get(SESSION_HEADER);
    const response = await this.forward(upstreamUrl, craftToken, headers, "POST", bodyText);
    if (!sessionId || !await this.isStale(response)) return response;

    const saved = await this.state.storage.get(`session:${sessionId}`);
    if (!saved?.initializeParams) return response;

    // CraftMCP explicitly rejected the session. Re-initialize and retry once.
    const fresh = await this.initializeUpstream(upstreamUrl, craftToken, headers, saved);
    if (!fresh.sessionId || !fresh.response.ok) return fresh.response;

    const retryHeaders = new Headers(headers);
    retryHeaders.set(SESSION_HEADER, fresh.sessionId);
    const retry = await this.forward(upstreamUrl, craftToken, retryHeaders, "POST", bodyText);

    const newState = {
      initializeParams: saved.initializeParams,
      protocolVersion: saved.protocolVersion,
    };
    await this.state.storage.put(`session:${fresh.sessionId}`, newState);
    return retry;
  }

  async initializeUpstream(upstreamUrl, craftToken, headers, saved) {
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: "gateway-reinitialize",
      method: "initialize",
      params: saved.initializeParams,
    });
    const initHeaders = new Headers(headers);
    initHeaders.delete(SESSION_HEADER);
    initHeaders.set("content-type", "application/json");
    initHeaders.set("accept", "application/json, text/event-stream");

    const response = await this.forward(upstreamUrl, craftToken, initHeaders, "POST", initBody);
    if (!response.ok) return { response, sessionId: null };

    const newSessionId = response.headers.get(SESSION_HEADER);
    if (!newSessionId) return { response, sessionId: null };

    const initialized = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const notifyHeaders = new Headers(initHeaders);
    notifyHeaders.set(SESSION_HEADER, newSessionId);
    await this.forward(upstreamUrl, craftToken, notifyHeaders, "POST", initialized);
    return { response, sessionId: newSessionId };
  }

  async isStale(response) {
    if (response.status !== 400 && response.status !== 404 && response.status !== 410) return false;
    const text = await response.clone().text();
    const lower = text.toLowerCase();
    return STALE_SESSION_PATTERNS.some((pattern) => lower.includes(pattern));
  }

  async forward(url, craftToken, headers, method, body) {
    const upstreamHeaders = new Headers(headers);
    upstreamHeaders.set("authorization", `Bearer ${craftToken}`);
    upstreamHeaders.set("accept", upstreamHeaders.get("accept") || "application/json, text/event-stream");
    if (body !== null && body !== undefined) upstreamHeaders.set("content-type", upstreamHeaders.get("content-type") || "application/json");

    try {
      return await fetch(url, {
        method,
        headers: upstreamHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
      });
    } catch {
      return new Response("Upstream CraftMCP is unreachable", { status: 502 });
    }
  }
}
