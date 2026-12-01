# CraftMCP Session Gateway

Cloudflare Worker + Durable Object gateway for CraftMCP. The configured upstream is Eternium: **http://eternium.playwithbao.com:49791/mcp**.

## What it does

- Exposes Claude's MCP endpoint at /mcp.
- Authenticates Claude requests with the Anthropic-allowed `x-api-key` header using BRIDGE_ACCESS_KEY (enter the key value only; no `Bearer` prefix), then forwards requests using the separate CRAFTMCP_TOKEN.
- Keeps both credentials in Worker secrets/environment bindings; it does not put either secret in synthetic request headers or Git.
- For legacy stateful Streamable HTTP sessions, gives the client a stable gateway session ID and stores the matching CraftMCP session ID in Durable Object storage.
- If CraftMCP rejects an upstream session as expired, initializes a replacement upstream session, sends notifications/initialized, updates the mapping, and retries the original request once. Claude continues using the same gateway session ID.
- Passes stateless MCP requests through without requiring or minting a session ID.
- Passes successful response streams through without buffering them. There is no global POST queue; only concurrent recovery attempts for the same expired session are coalesced.

## Important protocol and deployment notes

- MCP protocol revisions through 2025-11-25 support the initialize handshake and optional Streamable HTTP session IDs. The 2026-07-28 revision removes protocol-level sessions and the initialize handshake; requests using that stateless style are passed through as-is. The session repair path is for upstream CraftMCP deployments that still use the legacy stateful handshake.
- Session repair is best-effort. If CraftMCP cannot create a replacement session or rejects the retry, the gateway returns the original/retry error so the MCP client can perform its normal reconnect flow.
- Automated tests cover initialization ID translation, expired-session recovery, concurrent recovery, streaming pass-through, DELETE cleanup, and stateless requests. Run them with npm test.
- The configured Worker-to-Eternium connection currently uses plain HTTP. That means the CraftMCP bearer token is not encrypted on that network leg. Do not treat this as secure against network interception; use an HTTPS endpoint or a private encrypted tunnel before relying on it for sensitive administration.
- The live BaoHost CraftMCP endpoint has not been tested from this repository. Confirm that CraftMCP actually listens at http://eternium.playwithbao.com:49791/mcp; this must be the MCP listener, not merely the Minecraft Java port.

## Site icon

- public/favicon.ico is the website favicon.
- public/index.html is the root page. /mcp is routed through the Worker so the MCP endpoint remains active.
- A favicon does not guarantee Claude will use it for the connector icon. Claude controls how it resolves remote connector branding, and a workers.dev hostname may not use the endpoint's favicon.

## Setup

1. Connect this repository's main branch to the Cloudflare Worker named etn.
2. Leave the build command empty; use npx wrangler deploy as the deploy command and / as the root directory.
3. Add encrypted Worker secrets named BRIDGE_ACCESS_KEY and CRAFTMCP_TOKEN.
4. In Claude's connector settings, choose **No sign in** and add a Request header named `x-api-key`. Set its value to the exact BRIDGE_ACCESS_KEY secret value, without adding `Bearer `.
5. Confirm UPSTREAM_MCP_URL is the actual CraftMCP MCP endpoint. It is currently configured for http://eternium.playwithbao.com:49791/mcp.
6. Deploy and test with a separate MCP client before relying on the gateway for the main server.

## Configuration

UPSTREAM_MCP_URL is configured in wrangler.toml.

Secrets:

- BRIDGE_ACCESS_KEY: independent random key Claude sends as the value of the `x-api-key` request header (no `Bearer` prefix).
- CRAFTMCP_TOKEN: CraftMCP's token, stored only as a Cloudflare Worker secret.

Never commit real secrets, .dev.vars, or API tokens.


## Optional CraftMCP-Plus integration

CraftMCP-Plus is a companion Paper/Purpur plugin. It runs its own small MCP endpoint, while this Worker presents its tools inside the same `/mcp` connector as the original CraftMCP service.

1. Install the CraftMCP-Plus JAR on the Paper/Purpur test server and allocate a separate TCP port for its HTTP endpoint (default `25590`). Keep the original CraftMCP port unchanged.
2. Start the server and run `craftmcpplus credentials` in the server console. Copy the **read-only token**, **read-write token**, and **proxy secret** into Cloudflare Worker secrets. Never commit them to Git.
3. Set Worker variables/secrets:
   - `PLUS_MCP_URL`: the plugin endpoint, for example `http://YOUR_SERVER_HOST:ALLOCATED_PORT/mcp`.
   - `PLUS_READ_TOKEN`: plugin read-only token (secret).
   - `PLUS_WRITE_TOKEN`: plugin read-write token (secret, optional; omit it to keep all writes disabled).
   - `PLUS_PROXY_SECRET`: plugin proxy secret (secret).
   - `PLUS_PROXY_HEADER`: optional header name; defaults to `X-CraftMCP-Proxy`.
4. Set the plugin's `http.public-base-url` to the HTTPS Worker origin followed by `/plus` (for example `https://YOUR_WORKER_HOST/plus`) to enable signed file-transfer links through the Worker.
5. The Worker prefixes companion tool names with `craftmcpplus__`. Existing CraftMCP tool names are unchanged. Read-only calls use `PLUS_READ_TOKEN`; file edits, restores, transactions, and uploads use `PLUS_WRITE_TOKEN`.
6. Test on an isolated Purpur 26.3 server first. Do not expose the read-write token until read-only calls and transfer routing are verified.

The optional integration is disabled unless its URL and read-only token are configured. The original CraftMCP endpoint continues to work without these settings. Transfer URLs are signed and short-lived; the Worker adds the plugin's proxy-secret header and streams transfer bodies. The Worker-to-server connection still uses the URL scheme configured in `PLUS_MCP_URL`; use a trusted encrypted tunnel or HTTPS before sending sensitive credentials over an untrusted network.
