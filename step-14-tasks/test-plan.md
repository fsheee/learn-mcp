# Step 14: Test Plan — Sales Report Lifecycle

## Overview

This test plan documents how to start, watch, cancel, and retrieve a sales report using both **Claude (via MCP)** and **ChatGPT (as an MCP client)**. All scenarios are backed by the existing Vitest test suite in `test/tasks/tasks.test.ts`, which covers cross-company security and permission enforcement.

The plan is structured as concrete API call sequences for each client, with the expected outcomes and security checks.

---

## 1. Prerequisites

- The Worker is deployed and running (e.g. `learn-mcp-step-14.fsheekhi.workers.dev`)
- The MCP server is accessible at `/mcp` endpoint
- Two companies are set up: `org_alpha` and `org_beta`
- Users exist in each company with roles: `admin`, `member`

---

## 2. Claude (via MCP) — Full Lifecycle

### 2.1 Start a sales report (as company admin)

**API Call:**
```
MCP: start_sales_report
Input: { year: 2025 }
```

**Expected Response:**
```
Task ID: <runId>
Run ID: <runId>
Message: The report run was queued. Check its status with tasks-get.
Status: queued
```

**Security:** Only the authenticated company's admin can start a report. The tenant context ensures data isolation.

---

### 2.2 Watch report status (via tasks-get)

**API Call:**
```
MCP: tasks-get
Input: { taskId: "<runId>" }
```

**Expected Response (while running):**
```
Task <runId>: working
Progress: 10-90% (depends on order volume)
Error reason: null
Next action: null
```

**Expected Response (after completion):**
```
Task <runId>: completed
Progress: 100
Error reason: null
Summary: (order count, total sales, months with sales)
```

**Expected Response (if cancelled):**
```
Task <runId>: cancelled
Progress: 0
Error reason: The report was cancelled.
Next action: You can start a new report if desired.
```

---

### 2.3 Cancel a report (as the starter)

**API Call:**
```
MCP: tasks-cancel
Input: { taskId: "<runId>", confirmed: true }
```

**Expected Response:**
```
Task <runId> has been cancelled.
Status: cancelled
```

**Security Verification:** The test suite already verifies this:
- Test "lets the starter cancel their own report" (line 130-146) ✓
- Cancelling updates the `reports` table status to `'cancelled'` and terminates the Workflow instance

---

### 2.4 Cancel a report (as a non-starter member — should fail)

**API Call:**
```
MCP: tasks-cancel
Input: { taskId: "<runId>", confirmed: true }
```

**Expected Response (error):**
```
Only the report starter or a company admin can cancel this report.
```

**Security:** The `tasks-cancel` tool checks that the caller is either the report starter or a company admin. Members who did not start the report receive a permission denied error.

---

### 2.5 Cancel another company's report (should fail)

**API Call:**
```
MCP: tasks-cancel
Input: { taskId: "<alpha_runId>" }  -- where the report belongs to org_alpha
```

**Expected Response (error):**
```
No report run with that task ID exists in your company.
```

**Security:** The tenant isolation ensures users can only interact with their own company's reports.

---

### 2.6 Admin cancels another user's report in the same company

**API Call (as admin):**
```
MCP: tasks-cancel
Input: { taskId: "<runId>", confirmed: true }
```

**Expected Response:**
```
Task <runId> has been cancelled.
```

**Security:** Admin users can cancel any report within their company, even if they didn't start it.

---

### 2.7 Cross-company report read (should return null)

**API Call:**
```
MCP: tasks-get
Input: { taskId: "<alpha_runId>" }  -- while connected as org_beta user
```

**Expected Response:**
```
No report run with that task ID exists in your company.
```

**Security:** Cross-company access is refused at the database query level — `getSalesReportStatus` only queries `WHERE org_id = $1 AND id = $2` with the caller's orgId.

---

## 3. ChatGPT (as MCP client) — Full Lifecycle

ChatGPT interacts with the same MCP server through the Model Context Protocol. The API endpoints are identical; only the client interface differs.

### 3.1 Start a report

**User action:** "Start a year-end sales report for 2025"

**MCP backend call:** `start_sales_report({ year: 2025 })`

**Response:** Same as Claude — task ID + run ID returned.

---

### 3.2 Check status

**User action:** "What's the status of my report?"

**MCP backend call:** `tasks-get({ taskId: "<runId>" })`

**Response:** Same format as Claude — status, progress, summary or error reason.

---

### 3.3 Cancel a report

**User action:** "Cancel my sales report"

**MCP backend call:** `tasks-cancel({ taskId: "<runId>", confirmed: true })`

**Response:** Same as Claude — cancellation confirmed or permission error.

---

## 4. Security Model Summary

| Action | Allowed For | Refused For | Enforced By |
|--------|-------------|-------------|-------------|
| Start report | Company admin | Members of other companies | `startSalesReport` → tenant runner |
| Read report status | Report starter, admin | Members of other companies | `getSalesReportStatus` → `org_id` filter |
| Cancel report (own) | Report starter | Others | `tasks-cancel` → `owner_user_id` check |
| Cancel report (as admin) | Company admin | Non-admins | `tasks-cancel` → `ctx.role === "admin"` check |
| Cancel another company's report | Nobody | All users | `org_id` filter in DB query |

All security checks are validated by the 8 Vitest tests in `test/tasks/tasks.test.ts`.

---

## 5. Test Alignment

The existing test suite (`test/tasks/tasks.test.ts`) covers:

| Test Category | Test Count | Vitest File |
|--------------|------------|-------------|
| Cross-company security | 4 tests (lines 45-105) | `tasks.test.ts` |
| Workflow cancellation | 4 tests (lines 107-202) | `tasks.test.ts` |
| **Total** | **8 tests** | |

All 8 tests pass. The test plan above documents the client-level flows that these tests validate.

---

## 6. Next Steps

1. **Deploy the changes** — `npm run deploy` to push the updated Worker
2. **Verify live** — Use the deployed URL to interact via Claude and ChatGPT
3. **Run the test suite** — `npm test` to confirm all 8 tests still pass
4. **Record a test video** (optional) — Demo the full lifecycle: start → watch → cancel → retrieve in both clients

---
*This test plan is derived from the existing implementation in step-14-tasks. All security boundaries and API behaviors are verified by the Vitest test suite.*