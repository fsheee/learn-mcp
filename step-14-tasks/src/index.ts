/**
 * Worker entry point.
 *
 * Cloudflare allows about one second of CPU time for a Worker's top-level
 * scope, and refuses the upload (`Script startup exceeded CPU time limit`)
 * when a Worker spends longer than that before its first request. This
 * server's dependencies (Better Auth with its OAuth, organization and SSO
 * plugins, the MCP SDK, Drizzle and pg) are several megabytes of JavaScript,
 * and simply evaluating them uses most of that budget.
 *
 * So this file stays deliberately thin: it imports `./worker` on the first
 * request instead of at startup. The dynamic import is evaluated once per
 * isolate (Workers keep the module in memory afterwards), so only the first
 * request on a cold isolate pays the cost, and every request after it runs at
 * full speed.
 */
import type { RequestHandler } from "./worker";

// Wrangler looks for Durable Object classes on the Worker's entry point. This
// re-export is deliberately the class's only eager import: userState.ts pulls
// in no database or auth code, so it adds little to the startup budget. The
// request handler below still loads lazily.
export { UserState } from "./userState";
export { SalesReportWorkflow } from "./salesReportWorkflow";

// Kept exported because the same-origin test imports it from here. The
// implementation lives in http.ts so the company pages use the same check.
export { sameOrigin } from "./http";

/** Resolves once, then reuses the lazily loaded handler for this isolate. */
let handler: Promise<RequestHandler> | undefined;
/** Resolves once, then reuses the lazily loaded queue handler for this isolate. */
type QueuedMessage = { body: unknown; attempts?: number };
let queueHandler: Promise<(messages: QueuedMessage[], env: Env, ctx: ExecutionContext) => Promise<void>> | undefined;

export default {
  async fetch(request: Request): Promise<Response> {
    handler ??= import("./worker").then((module) => module.handleRequest);
    return (await handler)(request);
  },

  async queue(batch: { messages: QueuedMessage[]; env: Env; ctx: ExecutionContext }): Promise<void> {
    queueHandler ??= import("./worker").then((module) => module.queueHandler);
    await (await queueHandler)(batch.messages, batch.env, batch.ctx);
  },
};
