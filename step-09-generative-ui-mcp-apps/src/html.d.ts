/**
 * Wrangler imports files matched by the `Text` rule (see wrangler.jsonc) as
 * strings. The widget build writes its self-contained HTML to `dist/widgets/`,
 * and the server serves those strings as `ui://` resources.
 */
declare module "*.html" {
  const html: string;
  export default html;
}
