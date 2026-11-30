const SESSION_HEADER = "mcp-session-id";
const PROTOCOL_HEADER = "mcp-protocol-version";

const STALE_SESSION_STATUSES = new Set([400, 401, 404, 410]);
const STALE_SESSION_PATTERNS = [
  "unknown or expired mcp session",
  "expired mcp session",
  "invalid mcp session",
  "unknown mcp session",
  "session expired",
  "session not found",
  "no session found",
  "session does not exist",
  "session id not found",
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }

    if (!env.BRIDGE_ACCESS_KEY || !env.CRAFTMCP_TOKEN || !env.UPSTREAM_MCP_URL || !env.MCP_SESSION) {
      return new Response("Gateway is not configured", { status: 500 });
    }

    const authorization = request.headers.get("authorization") || "";
    const bridgeKey = request.headers.get("x-bridge-key") || "";
    if (
      authorization !== "Bearer " + env.BRIDGE_ACCESS_KEY &&
      bridgeKey !== env.BRIDGE_ACCESS_KEY
    ) {
      return new Response("Unauthorized", { status: 401 });
    }

    // Keep both secrets inside the Worker environment; never forward them as
    // synthetic request headers to the Durable Object.
    const id = env.MCP_SESSION.idFromName("craftmcp-session-gateway");
    const stub = env.MCP_SESSION.get(id);
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("x-bridge-key");

    return stub.fetch(new Request(request, { headers }));
  },
};

/**
 * Durable Object that gives the client a stable session ID while allowing the
 * upstream CraftMCP session to be replaced after expiration.
 *
 * Successful upstream response streams are returned untouched. Recovery is
 * serialized only per session and only when an expired-session response is
 * detected; ordinary POST/GET requests are not globally queued.
 */
export class McpSessionGateway {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.recoveryLocks = new Map();
  }

  async fetch(request) {
    const upstreamUrl = this.env.UPSTREAM_MCP_URL;
    const craftToken = this.env.CRAFTMCP_TOKEN;
    if (!upstreamUrl || !craftToken) {
      return new Response("Missing gateway configuration", { status: 500 });
    }

    const method = request.method.toUpperCase();
    const headers = new Headers(request.headers);

    if (method === "POST") {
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
        return this.forward(upstreamUrl, craftToken, headers, method, bodyText);
      }

      // Modern MCP protocol revisions are stateless and do not use initialize
      // or Mcp-Session-Id. Those requests naturally pass through unchanged.
      if (!Array.isArray(rpc) && rpc?.method === "initialize") {
        return this.handleInitialize(upstreamUrl, craftToken, headers, bodyText, rpc);
      }

      return this.forwardWithSession(upstreamUrl, craftToken, headers, method, bodyText);
    }

    if (method === "GET") {
      return this.forwardWithSession(upstreamUrl, craftToken, headers, method, null);
    }

    if (method === "DELETE") {
      return this.handleDelete(upstreamUrl, craftToken, headers);
    }

    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST, GET, DELETE" },
    });
  }

  async handleInitialize(upstreamUrl, craftToken, headers, bodyText, rpc) {
    const upstreamHeaders = new Headers(headers);
    upstreamHeaders.delete(SESSION_HEADER);

    const response = await this.forward(
      upstreamUrl,
      craftToken,
      upstreamHeaders,
      "POST",
      bodyText,
    );

    const upstreamSessionId = response.headers.get(SESSION_HEADER);
    if (!response.ok || !upstreamSessionId) return response;

    // The ID exposed to Claude is independent of CraftMCP's internal ID.
    const clientSessionId = crypto.randomUUID();
    const initializeParams = rpc.params && typeof rpc.params === "object" ? rpc.params : {};
    const protocolVersion =
      response.headers.get(PROTOCOL_HEADER) || initializeParams.protocolVersion || null;

    await this.state.storage.put(this.sessionKey(clientSessionId), {
      upstreamSessionId,
      initializeParams,
      protocolVersion,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    return this.replaceSessionHeader(response, clientSessionId);
  }

  async forwardWithSession(upstreamUrl, craftToken, headers, method, body) {
    const clientSessionId = headers.get(SESSION_HEADER);
    if (!clientSessionId) {
      // Stateless MCP requests have no session ID and are passed through.
      return this.forward(upstreamUrl, craftToken, headers, method, body);
    }

    const session = await this.state.storage.get(this.sessionKey(clientSessionId));
    if (!session?.upstreamSessionId) {
      return new Response("Unknown or expired MCP session", { status: 404 });
    }

    const upstreamHeaders = this.withUpstreamSession(headers, session);
    const response = await this.forward(
      upstreamUrl,
      craftToken,
      upstreamHeaders,
      method,
      body,
    );

    if (!(await this.isStaleSessionResponse(response))) {
      return this.replaceSessionHeaderIfPresent(response, clientSessionId);
    }

    const recovered = await this.recoverSession(
      clientSessionId,
      session.upstreamSessionId,
      headers,
    );

    // Let the MCP client perform its normal re-initialize flow if transparent
    // recovery fails. Returning the original 404 is valid Streamable HTTP
    // behavior for a terminated session.
    if (!recovered?.upstreamSessionId) return response;

    const retryHeaders = this.withUpstreamSession(headers, recovered);
    const retry = await this.forward(
      upstreamUrl,
      craftToken,
      retryHeaders,
      method,
      body,
    );
    return this.replaceSessionHeaderIfPresent(retry, clientSessionId);
  }

  async recoverSession(clientSessionId, staleUpstreamSessionId, requestHeaders) {
    const inFlight = this.recoveryLocks.get(clientSessionId);
    if (inFlight) return inFlight;

    const recovery = this.performRecovery(
      clientSessionId,
      staleUpstreamSessionId,
      requestHeaders,
    );
    this.recoveryLocks.set(clientSessionId, recovery);

    try {
      return await recovery;
    } finally {
      if (this.recoveryLocks.get(clientSessionId) === recovery) {
        this.recoveryLocks.delete(clientSessionId);
      }
    }
  }

  async performRecovery(clientSessionId, staleUpstreamSessionId, requestHeaders) {
    const key = this.sessionKey(clientSessionId);
    const current = await this.state.storage.get(key);
    if (!current?.initializeParams) return null;

    // Another request may already have repaired this same client session.
    if (current.upstreamSessionId !== staleUpstreamSessionId) return current;

    const initHeaders = new Headers(requestHeaders);
    initHeaders.delete(SESSION_HEADER);
    initHeaders.set("content-type", "application/json");
    initHeaders.set("accept", initHeaders.get("accept") || "application/json, text/event-stream");
    if (current.protocolVersion && !initHeaders.has(PROTOCOL_HEADER)) {
      initHeaders.set(PROTOCOL_HEADER, current.protocolVersion);
    }

    const initializeBody = JSON.stringify({
      jsonrpc: "2.0",
      id: "gateway-reinitialize",
      method: "initialize",
      params: current.initializeParams,
    });

    const initializeResponse = await this.forward(
      this.env.UPSTREAM_MCP_URL,
      this.env.CRAFTMCP_TOKEN,
      initHeaders,
      "POST",
      initializeBody,
    );

    const newUpstreamSessionId = initializeResponse.headers.get(SESSION_HEADER);
    if (!initializeResponse.ok || !newUpstreamSessionId) {
      await this.discardBody(initializeResponse);
      return null;
    }
    await this.discardBody(initializeResponse);

    const initializedHeaders = new Headers(initHeaders);
    initializedHeaders.set(SESSION_HEADER, newUpstreamSessionId);
    const initializedResponse = await this.forward(
      this.env.UPSTREAM_MCP_URL,
      this.env.CRAFTMCP_TOKEN,
      initializedHeaders,
      "POST",
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    );

    if (!initializedResponse.ok) {
      await this.discardBody(initializedResponse);
      return null;
    }
    await this.discardBody(initializedResponse);

    const updated = {
      ...current,
      upstreamSessionId: newUpstreamSessionId,
      protocolVersion:
        initializeResponse.headers.get(PROTOCOL_HEADER) || current.protocolVersion,
      updatedAt: Date.now(),
    };
    await this.state.storage.put(key, updated);
    return updated;
  }

  async handleDelete(upstreamUrl, craftToken, headers) {
    const clientSessionId = headers.get(SESSION_HEADER);
    if (!clientSessionId) {
      return this.forward(upstreamUrl, craftToken, headers, "DELETE", null);
    }

    const key = this.sessionKey(clientSessionId);
    const session = await this.state.storage.get(key);
    if (!session?.upstreamSessionId) {
      return new Response("Unknown or expired MCP session", { status: 404 });
    }

    const upstreamHeaders = this.withUpstreamSession(headers, session);
    const response = await this.forward(upstreamUrl, craftToken, upstreamHeaders, "DELETE", null);
    // The client has explicitly ended this logical session. Remove the local
    // mapping even when the server responds 405 (session deletion unsupported).
    await this.state.storage.delete(key);
    return response;
  }

  withUpstreamSession(headers, session) {
    const upstreamHeaders = new Headers(headers);
    upstreamHeaders.set(SESSION_HEADER, session.upstreamSessionId);
    if (session.protocolVersion && !upstreamHeaders.has(PROTOCOL_HEADER)) {
      upstreamHeaders.set(PROTOCOL_HEADER, session.protocolVersion);
    }
    return upstreamHeaders;
  }

  async isStaleSessionResponse(response) {
    if (!STALE_SESSION_STATUSES.has(response.status)) return false;
    const body = (await response.clone().text()).toLowerCase();
    return STALE_SESSION_PATTERNS.some((pattern) => body.includes(pattern));
  }

  replaceSessionHeaderIfPresent(response, clientSessionId) {
    if (!response.headers.has(SESSION_HEADER)) return response;
    return this.replaceSessionHeader(response, clientSessionId);
  }

  replaceSessionHeader(response, sessionId) {
    const headers = new Headers(response.headers);
    headers.set(SESSION_HEADER, sessionId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  async discardBody(response) {
    try {
      await response.body?.cancel();
    } catch {
      // The response body is being intentionally discarded after its headers
      // have been inspected; cancellation errors do not change recovery state.
    }
  }

  sessionKey(clientSessionId) {
    return "session:" + clientSessionId;
  }

  async forward(url, craftToken, headers, method, body) {
    const upstreamHeaders = new Headers(headers);
    upstreamHeaders.delete("authorization");
    upstreamHeaders.delete("x-bridge-key");
    upstreamHeaders.set("authorization", "Bearer " + craftToken);
    upstreamHeaders.set(
      "accept",
      upstreamHeaders.get("accept") || "application/json, text/event-stream",
    );
    if (body !== null && body !== undefined) {
      upstreamHeaders.set(
        "content-type",
        upstreamHeaders.get("content-type") || "application/json",
      );
    }

    try {
      // Do not buffer successful response bodies: SSE and other streaming
      // responses pass directly through the Worker.
      return await fetch(url, {
        method,
        headers: upstreamHeaders,
        body: method === "GET" || method === "HEAD" || method === "DELETE" ? undefined : body,
        redirect: "manual",
      });
    } catch {
      return new Response("Upstream CraftMCP is unreachable", { status: 502 });
    }
  }
}
