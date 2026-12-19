/**
 * Builds the MCP Apps widgets.
 *
 * Each widget is a React app bundled with esbuild into one self-contained HTML
 * file. Self-contained matters: the host runs a widget in a sandboxed iframe
 * that may not load scripts from other origins, so React and the MCP Apps SDK
 * travel with the page.
 *
 * Output: `dist/widgets/<name>.html`, which wrangler imports as text (see the
 * `rules` entry in wrangler.jsonc) and the server serves as a `ui://` resource.
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const widgetsDir = resolve(projectRoot, "widgets");
const outputDir = resolve(projectRoot, "dist", "widgets");

const widgets = [
  { entry: "OrdersTable.tsx", output: "orders-table.html", marker: "orders-table" },
  { entry: "SalesChart.tsx", output: "sales-chart.html", marker: "sales-chart" },
  { entry: "OrderForm.tsx", output: "order-form.html", marker: "order-form" },
  { entry: "TaskStatus.tsx", output: "task-status.html", marker: "task-status" },
];

async function buildWidgets(): Promise<void> {
  const template = readFileSync(resolve(widgetsDir, "template.html"), "utf8");
  mkdirSync(outputDir, { recursive: true });

  for (const widget of widgets) {
    const result = await build({
      entryPoints: [resolve(widgetsDir, widget.entry)],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      jsx: "automatic",
      minify: true,
      write: false,
      define: { "process.env.NODE_ENV": '"production"' },
      logLevel: "silent",
    });

    const javascript = result.outputFiles?.[0]?.text ?? "";
    if (javascript.length === 0) {
      throw new Error(`${widget.entry} produced an empty bundle.`);
    }

    // A "</script" inside the bundle would close the inline script early.
    const safeJavascript = javascript.replace(/<\/script/gi, "<\\/script");
    const html = template.replace("/*__WIDGET_JS__*/", () => safeJavascript);

    if (html.includes("/*__WIDGET_JS__*/")) {
      throw new Error("The widget template has no /*__WIDGET_JS__*/ placeholder.");
    }
    if (!html.includes('id="root"')) {
      throw new Error("The widget template has no React root element.");
    }

    writeFileSync(resolve(outputDir, widget.output), html);
    const kilobytes = Math.round(Buffer.byteLength(html) / 1024);
    console.log(`${widget.output} (${kilobytes} KB)`);
  }

  console.log(`Built ${widgets.length} widgets into dist/widgets/`);
}

buildWidgets().catch((error: unknown) => {
  console.error("Widget build failed:", error);
  process.exit(1);
});
