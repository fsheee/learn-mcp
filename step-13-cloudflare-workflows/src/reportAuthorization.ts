export function publishRefusalReason(
  starterRole: string | null,
  approverRole: string | null,
): string | null {
  if (starterRole === null) {
    return "The person who started this report is no longer a member of this company.";
  }
  if (approverRole !== "owner" && approverRole !== "admin") {
    return "The approver is no longer an admin of this company.";
  }
  return null;
}
