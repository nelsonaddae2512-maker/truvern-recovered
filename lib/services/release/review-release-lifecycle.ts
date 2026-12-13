import { lockReviewAssignment } from "@/lib/repositories/review-assignment-repository";
import {
  acquireOrganizationReviewCreditLock,
  type ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";

export async function lockReviewReleaseLifecycle(
  tx: ReviewCreditTransaction,
  organizationId: number,
  assignmentId: number,
): Promise<void> {
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  await lockReviewAssignment(tx, { organizationId, id: assignmentId });
}

export function isCancelledReviewState(state: string | null | undefined): boolean {
  return ["CANCELLED", "CANCELED"].includes(state?.trim().toUpperCase() ?? "");
}

export async function readReleaseRequestState(
  tx: ReviewCreditTransaction,
  assignment: { reviewRequestId: number | null; organizationId: number; vendorId: number | null },
) {
  if (assignment.reviewRequestId === null) return "CONFLICT";
  const request = await tx.reviewRequest.findUnique({
    where: { id: assignment.reviewRequestId },
    select: { organizationId: true, vendorId: true, status: true, assessmentId: true },
  });
  if (!request || request.organizationId !== assignment.organizationId || request.vendorId !== assignment.vendorId) {
    return "CONFLICT";
  }
  if (isCancelledReviewState(request.status)) return "CANCELLED";

  if (request.assessmentId !== null) {
    const assessment = await tx.assessment.findUnique({
      where: { id: request.assessmentId },
      select: { organizationId: true, vendorId: true, status: true },
    });
    if (
      !assessment || assessment.organizationId !== assignment.organizationId ||
      assessment.vendorId !== assignment.vendorId
    ) return "CONFLICT";
    if (assessment.status === "ARCHIVED") return "CANCELLED";
  }
  return "OPEN";
}
