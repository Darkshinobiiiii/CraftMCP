import test from "node:test";
import assert from "node:assert/strict";
import worker, { McpSessionGateway } from "../src/index.js";

class MemoryStorage {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.values.set(key, structuredClone(value)); }
  async delete(key) { return this.values.delete(key); }
}

function makeGateway(initial = {}) {
  const storage = new MemoryStorage(initial);
  const state = { storage };
  const env = {
    UPSTREAM_MCP_URL: "https://craftmcp.example/mcp",
    CRAFTMCP_TOKEN: "server-token",
  };
  return { gateway: new McpSessionGateway(state, env), storage };
}

function request(method, body, sessionId, extraHeaders = {}) {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    ...extraHeaders,
  });
  if (sessionId) headers.set("mcp-session-id", sessionId);
  if (body !== null && body !== undefined) headers.set("content-type", "application/json");
  return new Request("https://gateway.example/mcp", {
    method,
    headers,
    body: body === null || body === undefined ? undefined : body,
  });
}

const initParams = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "test-client", version: "1.0.0" },
};

function storedSession(upstreamSessionId = "upstream-old") {
  return {
    "session:client-stable": {
      upstreamSessionId,
      initializeParams: initParams,
      protocolVersion: "2025-11-25",
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

test("initialize exposes a gateway session ID, not CraftMCP's upstream ID", async (t) => {
  const { gateway, storage } = makeGateway();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
    status: 200,
    headers: {
      "content-type": "application/json",
      "mcp-session-id": "upstream-secret-id",
      "mcp-protocol-version": "2025-11-25",
    },
  });

  const response = await gateway.fetch(request("POST", JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize", params: initParams,
  })));

  assert.equal(response.status, 200);
  const clientId = response.headers.get("mcp-session-id");
  assert.ok(clientId);
  assert.notEqual(clientId, "upstream-secret-id");
  const saved = await storage.get("session:" + clientId);
  assert.equal(saved.upstreamSessionId, "upstream-secret-id");
  assert.equal(saved.protocolVersion, "2025-11-25");
});

test("expired upstream session is renewed without changing the client session ID", async (t) => {
  const { gateway, storage } = makeGateway(storedSession());
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const method = options.method;
    const session = new Headers(options.headers).get("mcp-session-id");
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    calls.push({ method, session, rpcMethod: body?.method });

    if (body?.method === "tools/list" && session === "upstream-old") {
      return new Response("Unknown or expired MCP session. Reconnect with a valid token.", { status: 404 });
    }
    if (body?.method === "initialize") {
      return new Response('{"jsonrpc":"2.0","id":"gateway-reinitialize","result":{}}', {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "upstream-new" },
      });
    }
    if (body?.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body?.method === "tools/list" && session === "upstream-new") {
      return new Response('{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("Unexpected upstream request: " + JSON.stringify({ method, session, body }));
  };

  const response = await gateway.fetch(request(
    "POST",
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    "client-stable",
  ));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("mcp-session-id"), null);
  assert.deepEqual(calls.map((c) => [c.rpcMethod, c.session]), [
    ["tools/list", "upstream-old"],
    ["initialize", null],
    ["notifications/initialized", "upstream-new"],
    ["tools/list", "upstream-new"],
  ]);
  const saved = await storage.get("session:client-stable");
  assert.equal(saved.upstreamSessionId, "upstream-new");
});

test("concurrent stale requests share one session recovery", async (t) => {
  const { gateway, storage } = makeGateway(storedSession());
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let initializeCount = 0;
  let staleCount = 0;
  globalThis.fetch = async (_url, options) => {
    const session = new Headers(options.headers).get("mcp-session-id");
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    if (body?.method === "tools/call" && session === "upstream-old") {
      staleCount += 1;
      return new Response("session expired", { status: 404 });
    }
    if (body?.method === "initialize") {
      initializeCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response("{}", {
        status: 200,
        headers: { "mcp-session-id": "upstream-new" },
      });
    }
    if (body?.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body?.method === "tools/call" && session === "upstream-new") {
      return new Response('{"jsonrpc":"2.0","id":3,"result":{}}', { status: 200 });
    }
    throw new Error("Unexpected upstream request: " + JSON.stringify({ session, body }));
  };

  const body = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "demo" } });
  const [one, two] = await Promise.all([
    gateway.fetch(request("POST", body, "client-stable")),
    gateway.fetch(request("POST", body, "client-stable")),
  ]);

  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.equal(staleCount, 2);
  assert.equal(initializeCount, 1);
  assert.equal((await storage.get("session:client-stable")).upstreamSessionId, "upstream-new");
});

test("successful SSE responses stream through without being buffered", async (t) => {
  const { gateway } = makeGateway(storedSession());
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("event: message\ndata: {\"ok\":true}\n\n"));
      controller.close();
    },
  });
  globalThis.fetch = async () => new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

  const response = await gateway.fetch(request("GET", null, "client-stable"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.match(await response.text(), /event: message/);
});

test("DELETE maps to the upstream session and removes the client mapping", async (t) => {
  const { gateway, storage } = makeGateway(storedSession());
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.method, "DELETE");
    assert.equal(new Headers(options.headers).get("mcp-session-id"), "upstream-old");
    return new Response(null, { status: 200 });
  };

  const response = await gateway.fetch(request("DELETE", null, "client-stable"));
  assert.equal(response.status, 200);
  assert.equal(await storage.get("session:client-stable"), undefined);
});

test("stateless MCP POST requests pass through without requiring a session", async (t) => {
  const { gateway } = makeGateway();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(new Headers(options.headers).has("mcp-session-id"), false);
    return new Response('{"jsonrpc":"2.0","id":4,"result":{}}', { status: 200 });
  };

  const response = await gateway.fetch(request(
    "POST",
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    null,
    { "mcp-protocol-version": "2026-07-28" },
  ));
  assert.equal(response.status, 200);
});


test("Claude authenticates with x-api-key only and client credentials are stripped", async () => {
  let receivedRequest;
  const env = {
    BRIDGE_ACCESS_KEY: "gateway-secret",
    CRAFTMCP_TOKEN: "upstream-secret",
    UPSTREAM_MCP_URL: "https://craftmcp.example/mcp",
    MCP_SESSION: {
      idFromName(name) {
        assert.equal(name, "craftmcp-session-gateway");
        return "test-session";
      },
      get(id) {
        assert.equal(id, "test-session");
        return {
          async fetch(request) {
            receivedRequest = request;
            return new Response("ok", { status: 200 });
          },
        };
      },
    },
  };

  const response = await worker.fetch(new Request("https://gateway.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": "gateway-secret",
      "x-bridge-key": "legacy-header-should-not-be-forwarded",
      authorization: "Bearer legacy-client-token",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
  }), env);

  assert.equal(response.status, 200);
  assert.equal(receivedRequest.headers.has("x-api-key"), false);
  assert.equal(receivedRequest.headers.has("x-bridge-key"), false);
  assert.equal(receivedRequest.headers.has("authorization"), false);
});

test("legacy x-bridge-key and Bearer client authentication are rejected", async () => {
  const env = {
    BRIDGE_ACCESS_KEY: "gateway-secret",
    CRAFTMCP_TOKEN: "upstream-secret",
    UPSTREAM_MCP_URL: "https://craftmcp.example/mcp",
    MCP_SESSION: { idFromName: () => "unused", get: () => ({ fetch: async () => new Response("unexpected") }) },
  };

  const legacyHeaderResponse = await worker.fetch(new Request("https://gateway.example/mcp", {
    method: "POST",
    headers: { "x-bridge-key": "gateway-secret" },
    body: "{}",
  }), env);
  assert.equal(legacyHeaderResponse.status, 401);

  const bearerResponse = await worker.fetch(new Request("https://gateway.example/mcp", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret" },
    body: "{}",
  }), env);
  assert.equal(bearerResponse.status, 401);
});
