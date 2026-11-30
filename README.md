# CraftMCP Session Gateway

Cloudflare Worker + Durable Object proxy for CraftMCP. The configured upstream is now Eternium: `http://eternium.playwithbao.com:49791/mcp`.

> **Not deployment-ready.** The gateway's session recovery and streaming behavior still need fixes and testing before connecting it to Eternium.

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
- The proxy currently serializes POST handling and may interfere with streaming requests. This must be fixed and validated before deployment.
- The connection from Worker to Eternium uses plain HTTP. Your CraftMCP token could be exposed on that leg; a private encrypted upstream connection (HTTPS or a tunnel) is still recommended.
- The configured target is Eternium, but do not deploy/connect it yet. The implementation has known issues and has not been live-tested.

## Site icon

- The uploaded pixel-art image is stored at `public/favicon.ico` and is served as the Worker's website favicon.
- `public/index.html` provides a simple root page. Cloudflare Workers static assets serve these files; `wrangler.toml` routes `/mcp` through the Worker so the MCP endpoint remains unchanged.
- Claude.ai's custom-connector icon selection is not controlled by this favicon alone. Current community testing reports that Claude may use the favicon for the connector URL's registrable root domain; with a `workers.dev` URL, the platform's `workers.dev` root branding may still be shown instead of this icon.

## Setup

1. Install Node.js (LTS) and Wrangler.
2. Clone this repo and run `npm install -g wrangler`.
3. Log in: `wrangler login`.
4. Create `.dev.vars` locally by copying `.dev.vars.example`, then fill in both secrets. Never commit `.dev.vars`.
5. Create the Durable Object namespace through Wrangler (the `wrangler.toml` SQLite migration declares the class).
6. Deploy with `wrangler deploy`.
7. In Cloudflare Worker settings, add the same secrets `BRIDGE_ACCESS_KEY` and `CRAFTMCP_TOKEN`. Confirm `UPSTREAM_MCP_URL` points to the intended endpoint; it is currently configured for Eternium.
8. Configure Claude's remote MCP connection to `https://YOUR-WORKER.workers.dev/mcp` and use the gateway key as the bearer token.

## Configuration

`UPSTREAM_MCP_URL` is configured in `wrangler.toml`. If your CraftMCP endpoint changes, update it before deployment.

Secrets:

- `BRIDGE_ACCESS_KEY`: independent, long random gateway key used by Claude.
- `CRAFTMCP_TOKEN`: CraftMCP's permanent token, stored only in Worker secrets.

## Security notes

- Do not commit real tokens or `.dev.vars`.
- Do not deploy this untested gateway to Eternium yet.
- Prefer a private encrypted upstream connection (HTTPS or a private tunnel) over HTTP.
- The gateway key and CraftMCP token should be distinct.
- If rotating the CraftMCP token, update the Worker secret and the server token together.
