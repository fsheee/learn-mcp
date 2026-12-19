---
name: step-14-prompt-2
description: MCP Tasks extension lifecycle and task/Workflow mapping plan
metadata:
  type: project
---

## MCP Tasks Extension Lifecycle (from docs and README)

The MCP Tasks extension (`io.modelcontextprotocol/tasks`) provides a standard way to expose long-running Workflow work as MCP tasks. Key aspects:

### Task Lifecycle States
- **working**: Task is running, in progress
- **input_required**: Task paused waiting for user confirmation/answer (via elicitation form)
- **completed**: Task finished successfully, result available
- **failed**: Task failed with error
- **cancelled**: Task was cancelled

### Task Handle
- A task handle (UUID) is returned immediately when starting a task
- The handle maps to a Cloudflare Workflow instance ID
- Any copy of the stateless Worker can answer `tasks/get` for a given handle

### Core Operations
- **tasks/start**: Creates a Workflow instance, returns task handle immediately
- **tasks/get**: Reads the Workflow instance status by its ID, returns current state
- **tasks/update**: Sends an answer to a task in `input_required` status
- **tasks/cancel**: Terminates the underlying Workflow run

### Ownership
- Every `tasks/get`, `tasks/cancel`, and `tasks/update` must verify the task belongs to the caller's company
- A task ID from another company should be refused (returns same response as non-existent)

### Ellicitation (input_required)
- When a report would cover > 1 year, task moves to `input_required`
- An elicitation form asks the user to confirm the size
- Answer returns via `tasks/update` with the user's response
- The answer must come from the same company/user who started the task
- Re-check membership when answer arrives; cancel if user was removed

### Fallback Tools
- `start_sales_report` and `get_report_status` remain for clients without Tasks support
- They provide the same functionality but in a single call (no handle)

### Task-to-Workflow Mapping
- Task ID = Workflow instance ID (the `runId` used in step 13)
- Stored in `public.reports` table with `org_id` for ownership checks
- Workflow states mapped to task states:
  - Workflow `queued` → Task `working`
  - Workflow `processing` → Task `working`  
  - Workflow `awaiting_approval` → Task `working` (or `input_required` for large reports)
  - Workflow `published` → Task `completed` with result
  - Workflow `failed` → Task `failed`
  - Workflow `cancelled` → Task `cancelled`

## Plan for Exposing generate_sales_report Through Tasks

### Changes Needed:

1. **Task Start (`start_sales_report` → task-based)**:
   - Instead of returning just `{runId, year}`, return a task handle
   - Create Workflow instance as before
   - Return `{taskId, runId, year, status}` immediately
   - Store task ownership (org_id, user_id) in the reports table

2. **Task Get (`tasks/get` implementation)**:
   - Read Workflow instance status by taskId
   - Map Workflow status to task state
   - Return task status with any available progress
   - Verify ownership (org_id match)

3. **Keep Fallback Tools**:
   - `start_sales_report` stays as plain tool (returns runId immediately)
   - `get_report_status` stays as plain tool
   - Both verified for same company/origins

4. **Progress Reporting**:
   - Workflow reports progress at each step (page processing, totals computed, etc.)
   - Each progress update is stored in the reports table
   - `tasks/get` reads latest status including progress

5. **Cancellation**:
   - `tasks/cancel` terminates the Workflow instance via `env.SALES_REPORT_WORKFLOW.get(taskId).terminate()`
   - Report status updated to `cancelled`
   - Resources cleaned up

6. **Large Report Handling (>1 year)**:
   - If report covers > 1 year of orders, start in `input_required` status
   - Elicitation form states: "This report covers X years of orders. Confirm to proceed?"
   - User must confirm via client UI
   - Answer returns via `tasks/update`
   - Workflow waits for answer with `step.waitForEvent`

### Ownership Check Pattern
Every task operation follows:
1. Look up report by taskId + org_id (from verified token)
2. If no report or org_id mismatch → return "task not found" error (same as non-existent)
3. If report exists and org_id matches → proceed with state/status

### Key Code Changes

**In server.ts**:
- Register `tasks/get` tool
- Register `tasks/cancel` tool  
- Modify `start_sales_report` to return task handle
- Modify `get_report_status` to also check task state

**In salesReports.ts**:
- Update `startSalesReport` to handle task creation and return taskId
- Add `getTaskStatus` function for `tasks/get`
- Add cancellation logic

**In reportWorkflow.ts**:
- Add event handling for cancellation
- Add `waitForEvent` for elicitation answers
- Report progress updates at each step

Let me now proceed to implement Prompt 3 - turning the Workflow into a task.