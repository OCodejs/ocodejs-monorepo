import OAuthProvider, { type AuthRequest, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { Hono } from "hono";
import { Octokit } from "octokit";

interface Env {
  OAUTH_KV: KVNamespace;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  MCP_RESOURCE: string;
  GITHUB_REDIRECT_URI: string;
  OAUTH_PROVIDER: OAuthHelpers;
}

type GitHubIdentity = { id: number; login: string; name: string | null; email: string | null };
type OAuthState = { request: AuthRequest; issuedAt: number };

const app = new Hono<{ Bindings: Env }>();
const encoder = new TextEncoder();

function getCookie(request: Request, name: string): string | undefined {
  return request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))?.slice(name.length + 1);
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]!);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function setCookie(name: string, value: string, maxAge = 600): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

function errorPage(message: string, status = 400): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>OCodeJS authorization</title><body style="background:#08090c;color:#f5f5f5;font:16px system-ui;padding:3rem"><h1>Authorization could not continue</h1><p>${escapeHtml(message)}</p></body></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    }
  });
}

app.get("/health", (c) => c.json({
  status: "ok",
  service: "ocodejs-mcp-oauth-staging",
  githubOAuthConfigured: Boolean(c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET),
  storageConfigured: Boolean(c.env.OAUTH_KV)
}));

app.get("/authorize", async (c) => {
  try {
    const oauthRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
    if (!oauthRequest.clientId) return errorPage("Invalid OAuth client.", 400);

    const client = await c.env.OAUTH_PROVIDER.lookupClient(oauthRequest.clientId);
    const csrf = crypto.randomUUID();
    const state = btoa(JSON.stringify(oauthRequest));
    const scopes = Array.isArray(oauthRequest.scope) ? oauthRequest.scope : [];
    const clientName = escapeHtml(client?.clientName || "Unknown MCP client");
    const resourceHost = escapeHtml(new URL(c.env.MCP_RESOURCE).host);

    const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize OCodeJS MCP</title><style>
      *{box-sizing:border-box}body{margin:0;background:#08090c;color:#f5f5f5;font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;min-height:100vh;display:grid;place-items:center;padding:20px}.card{width:min(100%,520px);border:1px solid #303030;padding:28px}.muted{color:#9ca3af}.scope{border:1px solid #303030;padding:10px;margin:8px 0}.actions{display:flex;gap:10px;margin-top:24px}button{background:#f5f5f5;color:#08090c;border:1px solid #f5f5f5;padding:12px 18px;font:inherit;cursor:pointer}button.secondary{background:transparent;color:#f5f5f5}</style></head><body><main class="card"><p class="muted">OCODEJS · MCP AUTHORIZATION</p><h1>Grant access?</h1><p><strong>${clientName}</strong> is requesting access to your OCodeJS MCP account.</p><p class="muted">Resource: ${resourceHost}</p><h2>Requested permissions</h2>${scopes.length ? scopes.map((scope: string) => `<div class="scope">${escapeHtml(scope)}</div>`).join("") : '<div class="scope">Basic MCP access</div>'}<p class="muted">You will sign in with GitHub. Your GitHub password is never shared with the MCP client.</p><form method="post" action="/authorize"><input type="hidden" name="state" value="${escapeHtml(state)}"><input type="hidden" name="csrf" value="${csrf}"><div class="actions"><button name="decision" value="deny" class="secondary" type="submit">Deny</button><button name="decision" value="approve" type="submit">Continue with GitHub</button></div></form></main></body></html>`;

    return new Response(body, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": setCookie("__Host-OJS-CSRF", csrf),
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer"
      }
    });
  } catch {
    return errorPage("Invalid or unsupported OAuth authorization request.", 400);
  }
});

app.post("/authorize", async (c) => {
  const form = await c.req.formData();
  const csrf = form.get("csrf");
  const encodedState = form.get("state");
  const decision = form.get("decision");

  if (typeof csrf !== "string" || csrf !== getCookie(c.req.raw, "__Host-OJS-CSRF") || typeof encodedState !== "string") {
    return errorPage("The authorization form expired. Restart the connection.", 400);
  }
  if (decision !== "approve") return errorPage("You denied this connection.", 403);

  let oauthRequest: AuthRequest;
  try {
    oauthRequest = JSON.parse(atob(encodedState)) as AuthRequest;
  } catch {
    return errorPage("Invalid authorization state.", 400);
  }
  if (!oauthRequest.clientId) return errorPage("Invalid authorization client.", 400);

  const stateToken = crypto.randomUUID();
  await c.env.OAUTH_KV.put(`github-state:${stateToken}`, JSON.stringify({
    request: oauthRequest,
    issuedAt: Date.now()
  } satisfies OAuthState), { expirationTtl: 600 });

  const github = new URL("https://github.com/login/oauth/authorize");
  github.searchParams.set("client_id", c.env.GITHUB_CLIENT_ID);
  github.searchParams.set("redirect_uri", c.env.GITHUB_REDIRECT_URI);
  github.searchParams.set("scope", "read:user user:email");
  github.searchParams.set("state", stateToken);

  const headers = new Headers({ location: github.href, "cache-control": "no-store" });
  headers.append("set-cookie", setCookie("__Host-OJS-GH-STATE", await sha256(stateToken)));
  headers.append("set-cookie", clearCookie("__Host-OJS-CSRF"));
  return new Response(null, { status: 302, headers });
});

app.get("/callback", async (c) => {
  const stateToken = c.req.query("state");
  const code = c.req.query("code");
  if (!stateToken || !code) return errorPage("GitHub did not return an authorization code.", 400);

  const expectedHash = getCookie(c.req.raw, "__Host-OJS-GH-STATE");
  if (!expectedHash || expectedHash !== await sha256(stateToken)) {
    return errorPage("OAuth state validation failed. Restart the connection.", 400);
  }

  const key = `github-state:${stateToken}`;
  const stored = await c.env.OAUTH_KV.get<OAuthState>(key, "json");
  await c.env.OAUTH_KV.delete(key);
  if (!stored || Date.now() - stored.issuedAt > 600_000) {
    return errorPage("OAuth state expired. Restart the connection.", 400);
  }

  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: c.env.GITHUB_CLIENT_ID,
      client_secret: c.env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: c.env.GITHUB_REDIRECT_URI
    })
  });
  if (!tokenResponse.ok) return errorPage("GitHub token exchange failed.", 502);

  const tokenData = await tokenResponse.json<{ access_token?: string }>();
  if (!tokenData.access_token) return errorPage("GitHub did not issue an access token.", 502);

  const octokit = new Octokit({ auth: tokenData.access_token });
  const { data } = await octokit.rest.users.getAuthenticated();
  const identity: GitHubIdentity = {
    id: data.id,
    login: data.login,
    name: data.name || data.login,
    email: data.email
  };

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    metadata: { label: identity.name || identity.login },
    props: { ...identity },
    request: stored.request,
    scope: stored.request.scope || ["mcp:read"],
    userId: String(identity.id)
  });

  const headers = new Headers({ location: redirectTo, "cache-control": "no-store" });
  headers.append("set-cookie", clearCookie("__Host-OJS-GH-STATE"));
  return new Response(null, { status: 302, headers });
});

function createMcpServer() {
  const server = new McpServer({ name: "OCodeJS MCP", version: "0.1.0" });
  const identity = getMcpAuthContext()?.props as GitHubIdentity | undefined;

  server.registerTool("whoami", {
    description: "Return the GitHub identity authorized for this OCodeJS MCP connection."
  }, async () => ({
    content: [{
      type: "text",
      text: identity
        ? JSON.stringify({ id: identity.id, login: identity.login, name: identity.name, email: identity.email })
        : "No authenticated identity."
    }]
  }));

  server.registerTool("ping", {
    description: "Check OCodeJS MCP availability."
  }, async () => ({
    content: [{ type: "text", text: "OCodeJS MCP is ready." }]
  }));

  return server;
}

const mcpHandler = createMcpHandler(createMcpServer);
const apiHandler = {
  fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
    return mcpHandler(request, bindings, ctx);
  }
} satisfies ExportedHandler<Env>;

export default new OAuthProvider<Env>({
  apiHandler,
  apiRoute: "/mcp",
  authorizeEndpoint: "/authorize",
  clientRegistrationEndpoint: "/register",
  defaultHandler: {
    fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
      return app.fetch(request, bindings, ctx);
    }
  },
  tokenEndpoint: "/token",
  scopesSupported: ["mcp:read", "mcp:write", "offline_access"],
  requiredScopes: ["mcp:read"],
  resourceMetadata: { resource: "https://ocodejs-mcp-oauth-staging.ocodejs-auth-staging.workers.dev/mcp" }
});
