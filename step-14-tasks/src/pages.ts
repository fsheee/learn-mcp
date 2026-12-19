/**
 * Two small HTML pages that Better Auth's OAuth provider redirects to.
 *
 * They are deliberately plain: the point of this step is the OAuth flow, not
 * front-end code. Both forms carry the signed `oauth_query` back to the
 * server, which is how Better Auth knows the request was not tampered with.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; }
    h1 { font-size: 1.35rem; }
    label { display: block; margin: 0.75rem 0 0.25rem; font-weight: 600; }
    input { width: 100%; box-sizing: border-box; padding: 0.5rem; font: inherit; }
    button { margin-top: 1rem; padding: 0.6rem 1rem; font: inherit; cursor: pointer; }
    .row { display: flex; gap: 0.75rem; }
    .error { color: #b00020; }
    .muted { opacity: 0.75; font-size: 0.9rem; }
    code { word-break: break-all; }
  </style>
</head>
<body>
${body}
</body>
</html>`;
}

/**
 * Renders the sign-in form.
 *
 * `signedQuery` is the whole query string Better Auth put on this page's URL
 * (client_id, scope, sig, exp...). The page posts it back as `oauth_query`,
 * which is how the authorization request survives the sign-in.
 */
export function signInPage(signedQuery: string, error?: string): string {
  return layout(
    "Sign in — Stockroom Notes",
    `<h1>Sign in to Stockroom Notes</h1>
  <p class="muted">An app is asking to use your notes. Sign in to continue.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  <form method="post" action="/sign-in">
    <input type="hidden" name="oauth_query" value="${escapeHtml(signedQuery)}" />
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required />
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required />
    <button type="submit">Sign in</button>
  </form>
  <p class="muted"><a href="/forgot-password?${escapeHtml(signedQuery)}">Forgot password?</a></p>
  <p class="muted">No account yet? <a href="/sign-up?${escapeHtml(signedQuery)}">Create one</a>.</p>`,
  );
}

export function signUpPage(signedQuery: string, error?: string): string {
  return layout(
    "Create account — Stockroom Notes",
    `<h1>Create your Stockroom account</h1>
  <p class="muted">An app is asking to use your notes. Create an account to continue.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  <form method="post" action="/sign-up">
    <input type="hidden" name="oauth_query" value="${escapeHtml(signedQuery)}" />
    <label for="name">Name</label>
    <input id="name" name="name" type="text" autocomplete="name" required />
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required />
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required />
    <button type="submit">Create account</button>
  </form>
  <p class="muted">Already have an account? <a href="/sign-in?${escapeHtml(signedQuery)}">Sign in</a>.</p>`,
  );
}

export function consentPage(signedQuery: string, error?: string): string {
  const params = new URLSearchParams(signedQuery);
  const clientId = params.get("client_id") ?? "An app";
  const scope = params.get("scope") ?? "your notes";

  // A Client ID Metadata Document puts a URL in client_id, so show its host:
  // the user can then check the request comes from the app they expect.
  let clientLabel = clientId;
  try {
    const url = new URL(clientId);
    if (url.protocol === "https:") clientLabel = `a client at ${url.host}`;
  } catch {
    // Not a URL: a dynamically registered client, show the ID as given.
  }

  return layout(
    "Allow access — Stockroom Notes",
    `<h1>Allow access?</h1>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  <p><strong>${escapeHtml(clientLabel)}</strong> is asking for access to:</p>
  <p><code>${escapeHtml(scope)}</code></p>
  <p class="muted">It will act as you until you remove its access. You can revoke consent later.</p>
  <form method="post" action="/consent">
    <input type="hidden" name="oauth_query" value="${escapeHtml(signedQuery)}" />
    <div class="row">
      <button type="submit" name="accept" value="yes">Allow</button>
      <button type="submit" name="accept" value="no">Deny</button>
    </div>
  </form>`,
  );
}

export function forgotPasswordPage(signedQuery: string, error?: string, success?: string): string {
  return layout(
    "Forgot password — Stockroom Notes",
    `<h1>Forgot password?</h1>
  <p class="muted">Enter your email address and we'll send you a link to reset your password.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  ${success ? `<p class="success" style="color: #065f00;">${escapeHtml(success)}</p>` : ""}
  <form method="post" action="/forgot-password">
    <input type="hidden" name="oauth_query" value="${escapeHtml(signedQuery)}" />
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required />
    <button type="submit">Send reset link</button>
  </form>
  <p class="muted">Remember your password? <a href="/sign-in?${escapeHtml(signedQuery)}">Sign in</a>.</p>`,
  );
}

export function resetPasswordPage(signedQuery: string, token: string, error?: string): string {
  return layout(
    "Reset password — Stockroom Notes",
    `<h1>Reset your password</h1>
  <p class="muted">Enter your new password below. It must be at least 8 characters.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  <form method="post" action="/reset-password">
    <input type="hidden" name="oauth_query" value="${escapeHtml(signedQuery)}" />
    <input type="hidden" name="token" value="${escapeHtml(token)}" />
    <label for="password">New password</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required />
    <label for="confirm">Confirm new password</label>
    <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required />
    <button type="submit">Reset password</button>
  </form>
  <p class="muted"><a href="/sign-in?${escapeHtml(signedQuery)}">Back to sign in</a>.</p>`,
  );
}

export function errorPage(message: string): string {
  return layout(
    "Something went wrong — Stockroom Notes",
    `<h1>Something went wrong</h1>
  <p>${escapeHtml(message)}</p>
  <p class="muted">Go back to your AI app and try connecting again.</p>`,
  );
}

export interface CompanyChoice {
  id: string;
  name: string;
  role: string;
}

/**
 * Lets a signed-in user choose which company their next connection speaks for.
 * A token speaks for one company for its whole life, so the user reconnects
 * after choosing rather than switching mid-token.
 */
export function companyPickerPage(
  companies: CompanyChoice[],
  activeOrgId: string,
  error?: string,
  notice?: string,
): string {
  const choices = companies
    .map(
      (company) => `<label style="display: flex; gap: 0.5rem; align-items: flex-start; margin: 0.75rem 0;">
    <input type="radio" name="orgId" value="${escapeHtml(company.id)}" style="width: auto; margin-top: 0.35rem;" ${
      company.id === activeOrgId ? "checked" : ""
    } />
    <span><strong>${escapeHtml(company.name)}</strong><br /><span class="muted">${escapeHtml(company.role)}</span></span>
  </label>`,
    )
    .join("\n");

  return layout(
    "Choose a company — Stockroom",
    `<h1>Choose a company</h1>
  <p class="muted">The company you choose is the one your AI app will act for. Reconnect from Claude or ChatGPT after saving.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  ${notice ? `<p class="success" style="color: #065f00;">${escapeHtml(notice)}</p>` : ""}
  <form method="post" action="/choose-company">
    ${choices}
    <button type="submit">Use this company</button>
  </form>
  <p class="muted"><a href="/create-company">Create another company</a></p>`,
  );
}

/**
 * Renders the form that creates a new company.
 *
 * Creating a company is not the same as choosing one: it only adds a company
 * and makes the signed-in user its owner. The company the user is working in
 * stays active until they choose the new one on the picker page, so a live
 * connection never silently changes tenants.
 */
export function createCompanyPage(error?: string): string {
  return layout(
    "Create a company — Stockroom",
    `<h1>Create a company</h1>
  <p class="muted">A new company starts empty and is separate from every other company: its own data, its own members. You become its admin.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  <form method="post" action="/create-company">
    <label for="name">Company name</label>
    <input id="name" name="name" type="text" maxlength="64" autocomplete="organization" required />
    <button type="submit">Create company</button>
  </form>
  <p class="muted">The company you are working in now is not changed. After creating one, <a href="/choose-company">choose it</a>, then reconnect from Claude or ChatGPT so your next token speaks for it.</p>`,
  );
}

export interface InvitationDetails {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
}

/**
 * Shows an invitation before the signed-in user accepts it. The page never
 * sends an email: the admin shares the link, and acceptance requires the
 * signed-in user's verified email to match the invitation.
 */
export function acceptInvitationPage(
  invitation: InvitationDetails,
  companyName: string,
  inviterName: string,
  error?: string,
): string {
  return layout(
    "Accept invitation — Stockroom",
    `<h1>Join ${escapeHtml(companyName)}</h1>
  <p><strong>${escapeHtml(inviterName)}</strong> invited <strong>${escapeHtml(invitation.email)}</strong> to join as <strong>${escapeHtml(invitation.role)}</strong>.</p>
  <p class="muted">This invitation expires ${escapeHtml(invitation.expiresAt)}.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
  <form method="post" action="/accept-invitation">
    <input type="hidden" name="id" value="${escapeHtml(invitation.id)}" />
    <button type="submit">Accept invitation</button>
  </form>`,
  );
}

/** A plain result page for actions that finish outside the MCP client. */
export function noticePage(
  title: string,
  message: string,
  linkHref?: string,
  linkLabel?: string,
): string {
  return layout(
    title,
    `<h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  ${linkHref && linkLabel ? `<p class="muted"><a href="${escapeHtml(linkHref)}">${escapeHtml(linkLabel)}</a></p>` : ""}`,
  );
}
