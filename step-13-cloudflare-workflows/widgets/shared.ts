/**
 * Shared plumbing for the step 9 widgets.
 *
 * A widget runs inside the host's sandboxed iframe and talks to the MCP server
 * only through the host: it subscribes to the tool result that opened it, and
 * it calls tools back with `app.callServerTool`. Nothing here is specific to
 * Claude or ChatGPT; every call is standard MCP Apps.
 */
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { WidgetData } from "./contracts";

/** Creates the app once per widget mount. */
export function createApp(name: string): App {
  return new App({ name, version: "1.0.0" }, {}, { autoResize: true });
}

/**
 * Applies the host's theme and style variables so the widget matches the chat
 * around it. Every value is optional, so the CSS keeps its own fallbacks.
 */
export function applyHostContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  const styles = context.styles;
  if (!styles) return;
  if (styles.variables) applyHostStyleVariables(styles.variables);
  if (styles.css?.fonts) applyHostFonts(styles.css.fonts);
}

/**
 * Subscribes to host context changes and returns the unsubscribe function.
 * Register it before `app.connect()` so the first change is not missed.
 */
export function watchHostContext(app: App): () => void {
  const listener = (context: McpUiHostContext) => applyHostContext(context);
  app.addEventListener("hostcontextchanged", listener);
  return () => app.removeEventListener("hostcontextchanged", listener);
}

function textFromContent(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter(
      (block): block is { type: "text"; text: string } =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text);
  return parts.length > 0 ? parts.join("\n") : null;
}

export type ToolResultRead =
  | { ok: true; data: WidgetData }
  | { ok: false; error: string };

/**
 * Reads a tool result. The host delivers `structuredContent` beside the text
 * block, so the widget reads data, never a JSON blob scraped out of prose.
 */
export function readToolResult(result: unknown): ToolResultRead {
  if (!result || typeof result !== "object") {
    return { ok: false, error: "The server returned no result." };
  }

  const value = result as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
  };

  if (value.isError === true) {
    return {
      ok: false,
      error: textFromContent(value.content) ?? "The server reported an error.",
    };
  }

  if (
    !value.structuredContent ||
    typeof value.structuredContent !== "object" ||
    Array.isArray(value.structuredContent)
  ) {
    return {
      ok: false,
      error: "The server sent no structured data for this widget.",
    };
  }

  return { ok: true, data: value.structuredContent as WidgetData };
}

/** Formats a month returned by the database, e.g. "2026-01-01" → "Jan 2026". */
export function formatMonthLabel(value: string): string {
  const match = /^(\d{4})-(\d{2})/.exec(value);
  if (!match) return value;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const month = months[Number(match[2]) - 1] ?? match[2];
  return `${month} ${match[1]}`;
}
