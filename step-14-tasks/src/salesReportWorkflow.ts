import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { SalesReportParams } from "./salesReportContracts";

export class SalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportParams
> {
  async run(
    event: WorkflowEvent<SalesReportParams>,
    step: WorkflowStep,
  ): Promise<void> {
    const { runSalesReportWorkflow } = await import("./reportWorkflowRunner");
    await runSalesReportWorkflow(this.env, event, step);
  }
}
