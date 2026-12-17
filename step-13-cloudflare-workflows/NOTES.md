
Live MCP Server URL: https://learn-mcp-step-13.fsheekhi.workers.dev/mcp


## What I built

I built the `generate_sales_report` Workflow class with durable steps that:
- Read a year of Neon sales data in pages (idempotent upserts by run ID)
- Compute summaries by month, product, and customer
- Save the finished report to a reports table in Neon owned by the user

Three MCP tools drive the workflow:
- `start_sales_report` - creates a Workflow instance and returns its run ID immediately
- `get_report_status` - returns the current step, any error, and the finished report summary
- `approve_report` - sends the approval event that waits for a manager (admin-only)

The workflow uses `step.waitForEvent` to pause until the `approve_report` tool sends the approval event, and re-checks the starter's membership and approver's admin status just before publishing. If either has been demoted or removed, the report is refused with a clear reason.

## Test Results

All tests pass:
- **181 tests passed** across **15 test files**
- **50 tenancy architecture tests** verify business tools use `forTenant(ctx, ...)`, company tools pass `env` and verified ctx, resources carry verified company, per-user state tools use verified object and tenant helper, write tools check limits
- **11 new test-specific tests** pass in `salesReports.test.ts` and `reportWorkflowPublish.test.ts`, covering:
  - Refusing to publish when the approver was demoted after approving
  - Refusing to publish when the person who started the run was removed
  - Publishing when the starter is still a member and the approver is still an admin
  - Leaving an already published report alone on a retry
  - Tenant isolation: not returning another company's run for a guessed run ID
  - Returns the caller's own run and hides totals until publication
  - Refusing a member who is not a current admin
  - Refusing another company's run even for an admin
  - Records approval and sends one event, then treats a published run as already sent

No test failures were found - the recent refactoring changes (TenantRunner dependency injection, expired vs "failed" status distinction, publishRefusalReason function, createMemberRoleLoader helper) were verified correct by the full test suite.


# Reflection: Step 13 - Durable Jobs with Cloudflare Workflows

## What I learned

I learned how Cloudflare Workflows provides durable execution for multi-step jobs that survive crashes, redeploys, and wait for people. The key concepts were:
- Workflows with `step.do` for named, saved steps that resume correctly across restarts
- `step.waitForEvent` for waiting on external events (like manager approval)
- `step.sleep` for pausing without CPU usage
- Making each step idempotent so retries give the same result
- Tenant isolation: every run carries the org envelope and tools refuse other company's runs
- Authority at run time: re-checking roles just before consequential actions


## What was hard and how I got past it

The tricky part was getting the tenant isolation and authorization right - especially the `publishRefusalReason` function that checks whether the starter is still a member and the approver is still an admin just before publishing. Making sure the `expired` vs `failed` status distinction was properly tracked with the `expiryRecorded` flag also required careful thought. I resolved this by carefully reading the test cases, tracing through the workflow execution order, and verifying that the expiry flag prevents the failure handler from overwriting an "expired" status with a generic "failed" status.

## What I will learn on my own

I'll look at step 14 to see how Tasks build on top of Workflows for long-running work, and I'll explore the Events extension in step 15 for more durable execution patterns. I also want to understand better how the per-company skills pattern from step 10 works with multi-tenant Workflows - particularly how skills attach from verified context and how list/read results use `cacheScope: "private"` so one company's answers don't leak to another.
