import { describe, expect, it } from "vitest";

/**
 * Architecture checks that run with `npm test`.
 *
 * The source is imported as text by Vite, so this works in the Workers test
 * runtime without filesystem access. The rules are deliberately simple: every
 * business tool goes through `forTenant(ctx, ...)`, and every company tool
 * goes through its module with the verified context. A change that drops one
 * of those calls fails the build.
 */

const sources = import.meta.glob("/src/server.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const serverSource = Object.values(sources)[0] ?? "";

const userStateSources = import.meta.glob("/src/userState.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const userStateSource = Object.values(userStateSources)[0] ?? "";

function routeFor(toolName: string): string {
  // Tools are registered through `server.registerTool(...)` or, from step 9,
  // through `registerAppTool(server, ...)` when they also open a widget.
  const routes = serverSource.split(
    /(?=server\.registerTool\(|registerAppTool\()/g,
  );
  const registration = new RegExp(
    `(?:server\\.registerTool\\(|registerAppTool\\(\\s*server\\s*,)\\s*["']${toolName}["']`,
  );
  const route = routes.find((candidate) => registration.test(candidate));
  if (!route) {
    throw new Error(`Tool ${toolName} is not registered in src/server.ts`);
  }
  return route;
}

const businessTools = [
  "list_customers",
  "get_customer",
  "list_products",
  "list_orders",
  "get_order",
  "answer_business_question",
  "get_sales_summary",
  "create_order",
  "compare_designs",
  "bulk_import_orders",
  "get_import_status",
  "list_imports",
] as const;

describe("business tools use the tenant router", () => {
  for (const toolName of businessTools) {
    it(`${toolName} calls forTenant(ctx, ...)`, () => {
      expect(routeFor(toolName)).toMatch(/forTenant\s*\(\s*ctx/);
    });
  }
});

describe("company tools use the verified context", () => {
  const expectations: Array<[string, RegExp]> = [
    ["list_my_companies", /listMyCompanies\s*\(\s*env\s*,\s*ctx/],
    ["get_company_settings", /getCompanySettings\s*\(\s*env\s*,\s*ctx/],
    ["update_company_settings", /updateCompanySettings\s*\(\s*env\s*,\s*ctx/],
    [
      "update_company_playbook",
      /updateCompanyPlaybook\s*\(\s*env\s*,\s*ctx/,
    ],
    ["invite_member", /inviteMember\s*\(\s*env\s*,\s*ctx/],
    ["remove_member", /removeMember\s*\(\s*env\s*,\s*ctx/],
  ];

  for (const [toolName, pattern] of expectations) {
    it(`${toolName} passes env and the verified ctx`, () => {
      expect(routeFor(toolName)).toMatch(pattern);
    });
  }
});

describe("resources carry no tenant identifier", () => {
  it("the settings resource reads the verified company", () => {
    const resources = serverSource.split(/(?=server\.registerResource\()/g);
    const settingsResource = resources.find((candidate) =>
      candidate.includes("COMPANY_SETTINGS_RESOURCE_URI"),
    );
    expect(settingsResource).toBeDefined();
    expect(settingsResource).toMatch(/getCompanySettings\s*\(\s*env\s*,\s*ctx/);
  });
});

describe("skills are attached from the verified context", () => {
  it("the skills extension gets env and ctx, never tool input", () => {
    expect(serverSource).toMatch(
      /createSkillsExtension\s*\(\s*env\s*,\s*ctx\s*\)\s*\.attach\s*\(\s*server\s*\)/,
    );
  });

  it("the extension is attached before createServer returns", () => {
    const attachAt = serverSource.indexOf("createSkillsExtension(");
    const returnAt = serverSource.lastIndexOf("return server;");
    expect(attachAt).toBeGreaterThan(-1);
    expect(returnAt).toBeGreaterThan(attachAt);
  });
});

describe("per-user state tools use the verified object", () => {
  for (const toolName of [
    "add_to_draft",
    "view_draft",
    "clear_draft",
    "submit_draft",
  ] as const) {
    it(`${toolName} gets the object from env and ctx`, () => {
      expect(routeFor(toolName)).toMatch(
        /getUserState\s*\(\s*env\s*,\s*ctx\s*\)/,
      );
    });
  }

  it("builds every object name with the step 7 tenant helper", () => {
    expect(userStateSource).toMatch(/tenantObjectName\s*\(\s*ctx\s*\)/);
  });
});

describe("write tools take a slot in the per-user limit", () => {
  for (const toolName of [
    "create_order",
    "bulk_import_orders",
    "update_company_settings",
    "update_company_playbook",
    "invite_member",
    "remove_member",
    "add_to_draft",
    "clear_draft",
    "submit_draft",
  ] as const) {
    it(`${toolName} checks the limit before writing`, () => {
      expect(routeFor(toolName)).toMatch(
        /await\s+writeLimitFailure\s*\(\s*ctx\s*\)/,
      );
    });
  }

  it("view_draft is read-only and takes no write slot", () => {
    expect(routeFor("view_draft")).not.toMatch(/writeLimitFailure/);
  });
});
