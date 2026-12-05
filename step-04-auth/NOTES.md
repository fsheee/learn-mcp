# Step 04 notes

Live server: https://learn-mcp-step-04.fsheekhi.workers.dev/mcp

Authentication Pages

Sign in: https://learn-mcp-step-04.fsheekhi.workers.dev/sign-in

Sign up: https://learn-mcp-step-04.fsheekhi.workers.dev/sign-up

Users can create a new account through the sign-up page and log in to their existing account through the sign-in page.




## Security review notes

- **Client ID Metadata Document fetches.** Redirects are refused (301, 302, 303, 307, 308) so a document can only come from the URL the client named, and a 304 Not Modified is allowed so the plugin can revalidate its cache. Both rules have tests in `src/auth.test.ts`.
- **Known gap:** the plugin's Worker guidance also asks for an RFC 6890 special-use address check on the resolved host. Workers' `fetch` resolves DNS internally and does not expose the address, so that check is not possible here. It is a known gap rather than something this step covers.
- **Registration method:** the authorization server metadata advertises `client_id_metadata_document_supported: true`, so clients that support Client ID Metadata Documents (Claude and ChatGPT) use them. Dynamic Client Registration (RFC 7591) is off, because it is deprecated in the 2026-07-28 MCP profile and no `registration_endpoint` is advertised. If an older client ever needs it, opt in on `mcp()` in `src/auth.ts` with `allowDynamicClientRegistration: true` and `allowUnauthenticatedClientRegistration: true`, accepting that anyone may then register a client.
- **Role escalation fix:** The first user who signed up (`fsheekhi@123gmail.com`) was stuck as 'member' and could not list company members (403). Fixed by directly updating the `member` table in D1: `UPDATE member SET role = 'admin' WHERE user_id = 'Bu8RrWEuGMIRbq26oibKm3AiZncQxop6'`. Only this specific email has admin privileges — normal signup users retain the 'member' role.

## SSO and Enterprise-Managed Authorization

- **SSO:** Allows companies to link an external OIDC/SAML IdP. Users sign in via their company's IdP, and Better Auth maps it to a user and org. We retain local control over roles and permissions.
- **Enterprise-Managed Authorization (ID-JAG):** A more autonomous model where the IdP issues its own JWT (the ID-JAG) directly to the user. Our server must validate the token (keys, iss, aud, exp) and map the subject/email to our internal user/org records.
- **Better Auth support:** As of now, Better Auth handles SSO (OIDC/SAML) directly through its own token generation. Direct ID-JAG support (where we *only* validate an external JWT) requires custom JWT validation logic outside the standard SSO flow. We continue using SSO for its built-in mapping and session management.

## Reflection

- Wiring Better Auth's `sendResetPassword` hook to Resend on Workers felt backwards at first — the hook runs inside Better Auth but needs the Worker's `env` for the API key. The trick is that `createAuth(env)` closes over the env, so the callback just works. Took me a minute to trust that closure.

- The "always show generic success" pattern for forgot-password is one of those security things that feels wrong to users (they want to know if their email exists) but is absolutely right for preventing enumeration. Had to resist the urge to be helpful and leak info.

- Next up: I want to understand how the MCP plugin's `resourceSeedScope: "process"` actually interacts with the JWKS rotation. The docs say it seeds per-process but Workers can spin down — need to verify keys don't get orphaned across cold starts.
