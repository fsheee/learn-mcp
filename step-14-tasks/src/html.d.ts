/**
 * Wrangler imports files matched by a `Text` rule as strings. `wrangler.jsonc`
 * maps Markdown files to `Text` for the skills in `skills/`, and the widget
 * build writes self-contained HTML to `dist/widgets/`, which the server serves
 * as `ui://` resources.
 */
declare module "*.html" {
  const html: string;
  export default html;
}

declare module "*.md" {
  const markdown: string;
  export default markdown;
}
