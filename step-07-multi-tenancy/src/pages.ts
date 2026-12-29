/**
 * The two small pages MCP sign-in needs.
 *
 * These are plain HTML with no script, because the OAuth flow does not need
 * one: the sign-in form posts to this Worker, and the consent form posts to
 * this Worker. Keeping them server-rendered means the pages work in any browser
 * and there is no client-side token handling to get wrong.
 */

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 1.5rem;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #f6f7f9;
    color: #1c2533;
  }
  main {
    width: 100%;
    max-width: 26rem;
    background: #ffffff;
    border: 1px solid #dde2e8;
    border-radius: 1rem;
    padding: 1.75rem;
    box-shadow: 0 10px 30px rgba(28, 37, 51, 0.08);
  }
  h1 { margin: 0 0 0.25rem; font-size: 1.35rem; }
  p { line-height: 1.5; }
  .muted { color: #5c6b7f; font-size: 0.9rem; }
  label { display: block; margin-top: 1rem; font-weight: 600; font-size: 0.9rem; }
  input, select {
    width: 100%;
    margin-top: 0.35rem;
    padding: 0.6rem 0.7rem;
    font: inherit;
    border: 1px solid #c6ced8;
    border-radius: 0.5rem;
    background: #ffffff;
    color: inherit;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-top: 1.25rem; }
  button {
    flex: 1 1 9rem;
    padding: 0.65rem 1rem;
    font: inherit;
    font-weight: 600;
    border-radius: 0.5rem;
    border: 1px solid #1c2533;
    background: #1c2533;
    color: #ffffff;
    cursor: pointer;
  }
  button.secondary { background: transparent; color: inherit; }
  .error {
    margin-top: 1rem;
    padding: 0.65rem 0.8rem;
    border-radius: 0.5rem;
    background: #fdecec;
    border: 1px solid #f3b6b6;
    color: #8a1f1f;
    font-size: 0.9rem;
  }
  a.action {
    display: inline-block;
    margin-top: 0.4rem;
    padding: 0.65rem 1rem;
    border-radius: 0.5rem;
    background: #1c2533;
    color: #ffffff;
    font-weight: 600;
    text-decoration: none;
  }
  ul { padding-left: 1.1rem; }
  li { margin: 0.3rem 0; }
  code { font-size: 0.85rem; word-break: break-all; }
`;

type PageOptions = {
  status?: number;
  /**
   * Sources for `form-action`. Defaults to `'self'`; `null` leaves the
   * directive out entirely. The consent page needs `null` because Chrome (and
   * Safari) check `form-action` against the redirect that follows a form post,
   * and that redirect goes to the MCP client's own origin:
   *
   *   POST /consent -> 303 https://chatgpt.com/connector_platform_oauth_redirect
   *
   * `form-action 'self'` blocks that hop and the console then blames the post
   * to /consent, which is misleading. The post is still same-origin guarded
   * (`isSameOrigin` in src/index.ts), and the page runs no script, so dropping
   * the directive costs nothing here.
   */
  formAction?: string | null;
  /** Cookies to attach when a page is rendered right after sign-in. */
  setCookies?: string[];
};

function page(
  title: string,
  body: string,
  options: PageOptions = {},
): Response {
  const status = options.status ?? 200;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;

  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    ...(options.formAction === null
      ? []
      : [`form-action ${options.formAction ?? "'self'"}`]),
    "frame-ancestors 'none'",
  ].join("; ");

  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // Not "no-referrer": with that policy browsers send `Origin: null` on
    // form posts, even same-origin ones, and the sign-in and consent posts
    // would be refused by the login-CSRF check in src/index.ts. "same-origin"
    // still keeps the page URL (and the signed OAuth query in it) away from
    // other sites.
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "content-security-policy": csp,
  });
  for (const cookie of options.setCookies ?? []) {
    headers.append("set-cookie", cookie);
  }

  return new Response(html, { status, headers });
}

export function renderSignInPage(options: {
  oauthQuery: string;
  email?: string;
  error?: string;
}): Response {
  const error =
    options.error === undefined
      ? ""
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`;

  return page(
    "Sign in to Stockroom",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">Stockroom is a sales-assistant MCP server. Sign in with the account you use for this company's notes.</p>
${error}
<form method="post" action="/sign-in">
  <input type="hidden" name="oauth_query" value="${escapeHtml(options.oauthQuery)}">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(options.email ?? "")}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
  <label for="name">Your name (only for a new account)</label>
  <input id="name" name="name" type="text" autocomplete="name" maxlength="120">
  <div class="actions">
    <button type="submit" name="intent" value="sign-in">Sign in</button>
    <button type="submit" name="intent" value="sign-up" class="secondary">Create account</button>
  </div>
</form>
<p class="muted">Your first sign-in creates a personal company. An admin can add teammates later.</p>`,
  );
}

export interface CompanyChoice {
  id: string;
  name: string;
  slug: string;
  role: string;
}

function companyOptions(
  companies: CompanyChoice[],
  activeId?: string | null,
): string {
  const active = activeId ?? companies[0]?.id;
  return companies
    .map((company) => {
      const label =
        company.slug.length > 0
          ? `${company.name} (${company.slug}) - ${company.role}`
          : `${company.name} - ${company.role}`;
      const selected = company.id === active ? " selected" : "";
      return `<option value="${escapeHtml(company.id)}"${selected}>${escapeHtml(label)}</option>`;
    })
    .join("");
}

/**
 * Shown before the consent page when one person belongs to several companies.
 *
 * The company chosen here becomes the session's active company, and the MCP
 * access token copies it into `org_id`. Choosing again on the consent page or
 * reconnecting later changes which company the tools act for.
 */
export function renderChooseCompanyPage(options: {
  oauthQuery: string;
  userEmail: string;
  companies: CompanyChoice[];
  activeId?: string | null;
  error?: string;
  setCookies?: string[];
}): Response {
  const error =
    options.error === undefined
      ? ""
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`;

  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">Signed in as ${escapeHtml(options.userEmail)}.</p>
<p>This MCP client will work in the company you choose. To work in another company, reconnect the server and choose it again.</p>
<form method="post" action="/choose-company">
  <input type="hidden" name="oauth_query" value="${escapeHtml(options.oauthQuery)}">
  <label for="organization_id">Company</label>
  <select id="organization_id" name="organization_id" required>
    ${companyOptions(options.companies, options.activeId)}
  </select>
  <div class="actions">
    <button type="submit">Continue</button>
  </div>
</form>
${error}`,
    { setCookies: options.setCookies },
  );
}

export function renderConsentPage(options: {
  oauthQuery: string;
  userEmail: string;
  clientId: string;
  scopes: string[];
  /** The company the token will name, or a picker when there are several. */
  companyName?: string;
  companies?: CompanyChoice[];
  activeOrgId?: string | null;
  error?: string;
}): Response {
  const error =
    options.error === undefined
      ? ""
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`;

  const scopes =
    options.scopes.length === 0
      ? "<li>Use the server on your behalf</li>"
      : options.scopes.map((scope) => `<li>${escapeHtml(describeScope(scope))}</li>`).join("");

  const companies = options.companies ?? [];
  let companyField = "";
  if (companies.length > 1) {
    companyField = `<label for="organization_id">Company</label>
  <select id="organization_id" name="organization_id" required>
    ${companyOptions(companies, options.activeOrgId)}
  </select>
  <p class="muted">The token will act for this company. To change it later, reconnect and choose again.</p>`;
  } else if (options.companyName !== undefined) {
    companyField = `<p class="muted">Company: ${escapeHtml(options.companyName)}</p>`;
  }

  return page(
    "Allow access to Stockroom",
    `<h1>Allow access to Stockroom</h1>
<p class="muted">Signed in as ${escapeHtml(options.userEmail)}.</p>
${companyField}
<p>An MCP client wants to use this server as you:</p>
<p><code>${escapeHtml(displayClientId(options.clientId))}</code></p>
<ul>${scopes}</ul>
<form method="post" action="/consent">
  <input type="hidden" name="oauth_query" value="${escapeHtml(options.oauthQuery)}">
  <div class="actions">
    <button type="submit" name="decision" value="allow">Allow</button>
    <button type="submit" name="decision" value="deny" class="secondary">Cancel</button>
  </div>
</form>
<p class="muted">You can disconnect the server in the client at any time. Removing you from the company stops access on the next tool call.</p>
${error}`,
    // The post redirects to the client's callback, so `form-action` must not
    // name this origin only. See PageOptions.formAction.
    { formAction: null },
  );
}

export function renderMessagePage(
  title: string,
  message: string,
  options: { hint?: string; action?: { href: string; label: string } } = {},
): Response {
  const hint =
    options.hint === undefined
      ? ""
      : `<p class="muted">${escapeHtml(options.hint)}</p>`;
  const action =
    options.action === undefined
      ? ""
      : `<p><a class="action" href="${escapeHtml(options.action.href)}">${escapeHtml(options.action.label)}</a></p>`;

  return page(
    title,
    `<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
${hint}
${action}`,
  );
}

/**
 * The login-CSRF guard refused a form post. A bare "Forbidden" tells the person
 * nothing, so this page names the Origin the browser sent: that is the whole
 * diagnosis when a browser setting, extension or proxy rewrites the header.
 */
export function renderBlockedPage(options: {
  origin: string;
  received: string;
}): Response {
  return page(
    "Sign-in blocked",
    `<h1>Sign-in blocked</h1>
<p>The sign-in form was posted from a different site, so it was refused. This protects you: another site cannot sign you in as itself.</p>
<ul>
  <li>Origin the browser sent: <code>${escapeHtml(options.received)}</code></li>
  <li>This server's origin: <code>${escapeHtml(options.origin)}</code></li>
</ul>
<p>Go back, reload the sign-in page and try again. If it keeps happening, a browser extension, a proxy or a privacy setting is rewriting the request; retry in a private window with extensions turned off.</p>`,
    { status: 403 },
  );
}

function describeScope(scope: string): string {
  switch (scope) {
    case "openid":
      return "Confirm your identity";
    case "profile":
      return "Read your name";
    case "email":
      return "Read your email address";
    case "offline_access":
      return "Stay connected while you are away";
    default:
      return scope;
  }
}

/** Shows a URL client id as its host, so a long document URL stays readable. */
function displayClientId(clientId: string): string {
  try {
    const url = new URL(clientId);
    if (url.protocol === "https:") return url.hostname;
  } catch {
    // Not a URL: Dynamic Client Registration ids are opaque strings.
  }
  return clientId;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
