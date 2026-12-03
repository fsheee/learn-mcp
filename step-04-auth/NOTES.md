# Step 04 notes

Live server: <!-https://learn-mcp-step-04.fsheekhi.workers.dev/mcp -->

## Security review notes

- **Client ID Metadata Document fetches.** Redirects are refused (301, 302, 303, 307, 308) so a document can only come from the URL the client named, and a 304 Not Modified is allowed so the plugin can revalidate its cache. Both rules have tests in `src/auth.test.ts`.
- **Known gap:** the plugin's Worker guidance also asks for an RFC 6890 special-use address check on the resolved host. Workers' `fetch` resolves DNS internally and does not expose the address, so that check is not possible here. It is a known gap rather than something this step covers.
- **Registration method:** the authorization server metadata advertises `client_id_metadata_document_supported: true`, so clients that support Client ID Metadata Documents (Claude and ChatGPT) use them. Dynamic Client Registration stays available only as the spec's fallback for older clients.

## SSO and Enterprise-Managed Authorization

- **SSO:** Allows companies to link an external OIDC/SAML IdP. Users sign in via their company's IdP, and Better Auth maps it to a user and org. We retain local control over roles and permissions.
- **Enterprise-Managed Authorization (ID-JAG):** A more autonomous model where the IdP issues its own JWT (the ID-JAG) directly to the user. Our server must validate the token (keys, iss, aud, exp) and map the subject/email to our internal user/org records.
- **Better Auth support:** As of now, Better Auth handles SSO (OIDC/SAML) directly through its own token generation. Direct ID-JAG support (where we *only* validate an external JWT) requires custom JWT validation logic outside the standard SSO flow. We continue using SSO for its built-in mapping and session management.

## Reflection

<!-- What I learned, what was hard and how I got past it, and what I will learn next on my own. -->
