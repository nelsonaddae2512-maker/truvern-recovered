import "server-only";
import prisma from "@/lib/prisma";
import {
  acquireOrganizationReviewCreditLock,
} from "@/lib/repositories/review-credit-ledger-repository";
import {
  lockReviewAssignment,
} from "@/lib/repositories/review-assignment-repository";
import {
  resolveLockedReviewCreditState,
} from "@/lib/services/review-credit-ledger-service";

export type ReviewWorkspaceReservationSnapshot = {
  assignmentId: number;
  organizationId: number;
  vendorId: number;
  reviewRequestId: number | null;
  assignmentType: string;
  status: string;
  updatedAt: string | Date | null;
};

/**
 * Presentation-only reservation identity reader.
 *
 * Call only after the page has authorized the displayed
 * assignment. This helper does not grant authorization.
 *
 * The cancellation transaction must independently
 * authorize and validate the returned identity.
 */
export async function readWorkspaceReservationIdentity(
  snapshot: ReviewWorkspaceReservationSnapshot,
): Promise<string | null> {
  if (
    !Number.isSafeInteger(snapshot.assignmentId) ||
    snapshot.assignmentId <= 0 ||
    !Number.isSafeInteger(snapshot.organizationId) ||
    snapshot.organizationId <= 0 ||
    !Number.isSafeInteger(snapshot.vendorId) ||
    snapshot.vendorId <= 0 ||
    (
      snapshot.reviewRequestId !== null &&
      (
        !Number.isSafeInteger(snapshot.reviewRequestId) ||
        snapshot.reviewRequestId <= 0
      )
    ) ||
    snapshot.assignmentType.trim().toUpperCase() !== "TRUVERN" ||
    snapshot.status.trim().toUpperCase() !== "PENDING" ||
    snapshot.updatedAt === null
  ) {
    return null;
  }

  const expectedUpdatedAt = new Date(
    snapshot.updatedAt instanceof Date
      ? snapshot.updatedAt.getTime()
      : snapshot.updatedAt,
  ).getTime();

  if (!Number.isFinite(expectedUpdatedAt)) {
    return null;
  }

  return prisma.$transaction(
    async (tx) => {
      await acquireOrganizationReviewCreditLock(
        tx,
        snapshot.organizationId,
      );

      await lockReviewAssignment(tx, {
        id: snapshot.assignmentId,
        organizationId: snapshot.organizationId,
      });

      const current = await tx.reviewAssignment.findUnique({
        where: { id: snapshot.assignmentId },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          reviewRequestId: true,
          assignmentType: true,
          status: true,
          reviewerUserId: true,
          startedAt: true,
          claimedAt: true,
          submittedAt: true,
          completedAt: true,
          updatedAt: true,
        },
      });

      if (
        !current ||
        current.id !== snapshot.assignmentId ||
        current.organizationId !== snapshot.organizationId ||
        current.vendorId !== snapshot.vendorId ||
        current.reviewRequestId !== snapshot.reviewRequestId ||
        current.assignmentType.trim().toUpperCase() !== "TRUVERN" ||
        current.status.trim().toUpperCase() !== "PENDING" ||
        current.reviewerUserId !== null ||
        current.startedAt !== null ||
        current.claimedAt !== null ||
        current.submittedAt !== null ||
        current.completedAt !== null ||
        current.updatedAt.getTime() !== expectedUpdatedAt
      ) {
        return null;
      }

      const { resolution } = await resolveLockedReviewCreditState(
        tx,
        {
          organizationId: current.organizationId,
          assignmentId: current.id,
          reviewRequestId: current.reviewRequestId,
          vendorId: current.vendorId,
        },
      );

      return resolution.state === "RESERVED"
        ? resolution.keys.reservation
        : null;
    },
    { isolationLevel: "ReadCommitted" },
  );
}