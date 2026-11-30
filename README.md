# CraftMCP Session Gateway

Cloudflare Worker + Durable Object proxy for the CraftMCP test-server endpoint. It stores CraftMCP initialization parameters and, **only when CraftMCP explicitly reports a stale/expired session**, reinitializes and retries the request once.

> Test server only. Do not point this at your production Minecraft server without reviewing and testing the gateway first.

## What it does

- Exposes a single Claude MCP endpoint: `/mcp`.
- Authenticates clients using a separate `BRIDGE_ACCESS_KEY`.
- Replaces client authorization with CraftMCP's `CRAFTMCP_TOKEN`.
- Stores initialize parameters for each CraftMCP session in Durable Object storage.
- When CraftMCP responds with a matching expired-session error (HTTP 400/404/410), initializes a fresh upstream session, sends `notifications/initialized`, then retries the original request once.
- Does not retry generic errors or responses that don't match the expired-session patterns.

## Important limitations / testing

- This is an initial implementation. Confirm CraftMCP's exact expired-session status/body before relying on automatic recovery. If the server uses a different message, add that exact phrase to `STALE_SESSION_PATTERNS`.
- Streamable HTTP requests with JSON-RPC arrays (batches) are passed through and are not session-repaired.
- This proxy uses the shared upstream session behavior of the gateway and serializes POST handling. Validate with your MCP client before routine use.
- The connection from Worker to the current BaoHost test endpoint uses plain HTTP. Your CraftMCP token could be exposed on that leg; use only with your test server and rotate the token. Weekly rotation reduces exposure duration but does not encrypt traffic.
- This gateway is not intended for Eternium's production server.

## Setup

1. Install Node.js (LTS) and Wrangler.
2. Clone this repo and run `npm install -g wrangler`.
3. Log in: `wrangler login`.
4. Create `.dev.vars` locally by copying `.dev.vars.example`, then fill in both secrets. Never commit `.dev.vars`.
5. Create the Durable Object namespace through Wrangler (the `wrangler.toml` SQLite migration declares the class).
6. Deploy with `wrangler deploy`.
7. In Cloudflare Worker settings, add the same secrets `BRIDGE_ACCESS_KEY` and `CRAFTMCP_TOKEN`. Confirm `UPSTREAM_MCP_URL` points to your test server only.
8. Configure Claude's remote MCP connection to `https://YOUR-WORKER.workers.dev/mcp` and use the gateway key as the bearer token.

## Configuration

`UPSTREAM_MCP_URL` is configured in `wrangler.toml`. If your CraftMCP endpoint changes, update it before deployment.

Secrets:

- `BRIDGE_ACCESS_KEY`: independent, long random gateway key used by Claude.
- `CRAFTMCP_TOKEN`: CraftMCP's permanent token, stored only in Worker secrets.

## Security notes

- Do not commit real tokens or `.dev.vars`.
- Keep CraftMCP exposed only on the test server.
- Prefer a private encrypted upstream connection (HTTPS or a private tunnel) over HTTP.
- The gateway key and CraftMCP token should be distinct.
- If rotating the CraftMCP token, update the Worker secret and the server token together.
