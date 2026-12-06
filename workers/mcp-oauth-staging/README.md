# OCodeJS MCP OAuth — Staging

Isolated Cloudflare Worker for authorizing Vercel and other remote MCP clients with GitHub identity.

## Endpoints

- `/.well-known/oauth-authorization-server` — authorization-server discovery
- `/.well-known/oauth-protected-resource` — protected-resource metadata
- `/authorize` — consent and GitHub sign-in
- `/callback` — GitHub OAuth callback
- `/token` — MCP client token exchange
- `/register` — Dynamic Client Registration compatibility
- `/mcp` — protected MCP Streamable HTTP endpoint

## Staging configuration

Worker: `ocodejs-mcp-oauth-staging`

Expected origin: `https://ocodejs-mcp-oauth-staging.huynhthuongg2505-f9b.workers.dev`

GitHub OAuth App:
- Homepage URL: `https://ocodejs-mcp-oauth-staging.huynhthuongg2505-f9b.workers.dev`
- Authorization callback URL: `https://ocodejs-mcp-oauth-staging.huynhthuongg2505-f9b.workers.dev/callback`

Required Worker secrets (do not commit values): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `COOKIE_ENCRYPTION_KEY` (random 32+ byte secret).

KV namespace: `ocodejs-mcp-oauth-staging` (`23640e93e0534ba0a70f4910eaa24bfc`).

## Deploy and verify

Run `npm ci`, `npm run typecheck`, then `npm run deploy`. Verify discovery metadata, protected-resource metadata, unauthenticated MCP challenge, GitHub sign-in, consent, token exchange, and `whoami` / `ping` tools.

The OAuth provider library handles MCP OAuth discovery, authorization-code + PKCE, token issuance, refresh, revocation, and protected-resource metadata. This Worker handles GitHub as upstream identity and binds GitHub identity to the issued MCP token.

## Security

- One-time, TTL-limited OAuth state in KV, bound to a browser cookie hash.
- Consent on every authorization attempt.
- CSRF token checked against a Secure, HttpOnly, SameSite cookie.
- GitHub access tokens are not returned to the MCP client.
- No credentials are committed.
- Staging only; no production hostname or DNS changes.
