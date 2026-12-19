import { describe, expect, it } from "vitest";
import { publishRefusalReason } from "./reportAuthorization";

describe("publish authorization", () => {
  it("refuses publication when an approver is demoted after sending approval", () => {
    const membership = new Map([
      ["starter", "member"],
      ["manager", "admin"],
    ]);
    const approvalEvent = { approverUserId: "manager" };

    membership.set(approvalEvent.approverUserId, "member");

    expect(
      publishRefusalReason(
        membership.get("starter") ?? null,
        membership.get(approvalEvent.approverUserId) ?? null,
      ),
    ).toBe("The approver is no longer an admin of this company.");
  });

  it("refuses publication when the report starter is removed", () => {
    expect(publishRefusalReason(null, "owner")).toBe(
      "The person who started this report is no longer a member of this company.",
    );
  });

  it("allows a current owner or admin to approve for a current member", () => {
    expect(publishRefusalReason("member", "owner")).toBeNull();
    expect(publishRefusalReason("member", "admin")).toBeNull();
  });
});
