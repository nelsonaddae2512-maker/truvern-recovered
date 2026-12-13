import prisma from "@/lib/prisma";
import { AssessmentStatus } from "@prisma/client";
import {
  resolveLockedReviewCreditState,
  reverseReviewCredits,
} from "@/lib/services/review-credit-ledger-service";

export type CancelAssessmentInput = {
  assessmentId: number;
  authorizedOrganizationId: number;
  actorUserId: string | null;
};

type CancellationResult = {
  status: number;
  body: Record<string, unknown>;
};

class CancellationRejected extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CancellationRejected";
  }
}

function reject(status: number, message: string): never {
  throw new CancellationRejected(status, message);
}

function validId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647
  );
}

function upper(value: unknown): string {
  return typeof value === "string"
    ? value.trim().toUpperCase()
    : "";
}

export async function cancelAssessment(
  input: CancelAssessmentInput,
): Promise<CancellationResult> {
  if (
    !validId(input.assessmentId) ||
    !validId(input.authorizedOrganizationId)
  ) {
    return {
      status: 400,
      body: { ok: false, error: "Invalid cancellation context." },
    };
  }

  if (
    typeof input.actorUserId !== "string" ||
    !input.actorUserId.trim()
  ) {
    return {
      status: 401,
      body: { ok: false, error: "Authentication required." },
    };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        select pg_advisory_xact_lock(
          1414682179::bigint * 4294967296::bigint +
          ${input.authorizedOrganizationId}::bigint
        )
      `;

      const assessment = await tx.assessment.findUnique({
        where: { id: input.assessmentId },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          reviewAssignmentId: true,
          status: true,
          token: true,
        },
      });

      if (
        !assessment ||
        assessment.organizationId !== input.authorizedOrganizationId
      ) {
        reject(404, "Assessment not found.");
      }

      if (!validId(assessment.vendorId)) {
        reject(409, "Assessment vendor association is unresolved.");
      }

      const vendor = await tx.vendor.findUnique({
        where: { id: assessment.vendorId },
        select: { organizationId: true },
      });

      if (
        !vendor ||
        vendor.organizationId !== input.authorizedOrganizationId
      ) {
        reject(409, "Assessment vendor association is inconsistent.");
      }

      const requests = await tx.reviewRequest.findMany({
        where: { assessmentId: assessment.id },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          status: true,
        },
        orderBy: { id: "asc" },
      });

      if (
        requests.some(
          (request) =>
            request.organizationId !== input.authorizedOrganizationId ||
            request.vendorId !== assessment.vendorId,
        )
      ) {
        reject(409, "Review request association is inconsistent.");
      }

      // Request cancellation is fail-closed.
      // Unknown or terminal states are not overwritten.
      for (const request of requests) {
        const requestStatus = upper(request.status);

        if (
          ![
            "REQUESTED",
            "CANCELLED",
            "CANCELED",
          ].includes(requestStatus)
        ) {
          reject(409, "Review request is not eligible for cancellation.");
        }
      }

      const requestIds = requests.map((request) => request.id);

      const assignments = await tx.reviewAssignment.findMany({
        where: {
          OR: [
            { reviewRequestId: { in: requestIds } },
            ...(assessment.reviewAssignmentId === null
              ? []
              : [{ id: assessment.reviewAssignmentId }]),
          ],
        },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          reviewRequestId: true,
          assignmentType: true,
          status: true,
        },
        orderBy: { id: "asc" },
      });

      if (
        assessment.reviewAssignmentId !== null &&
        !assignments.some(
          (assignment) => assignment.id === assessment.reviewAssignmentId,
        )
      ) {
        reject(409, "Direct review assignment is missing.");
      }

      for (const assignment of assignments) {
        if (
          assignment.organizationId !== input.authorizedOrganizationId ||
          assignment.vendorId !== assessment.vendorId ||
          assignment.reviewRequestId === null ||
          !requestIds.includes(assignment.reviewRequestId)
        ) {
          reject(409, "Review assignment association is inconsistent.");
        }
      }

      const ambiguous = await tx.reviewAssignment.findFirst({
        where: {
          organizationId: input.authorizedOrganizationId,
          vendorId: assessment.vendorId,
          assignmentType: {
            equals: "TRUVERN",
            mode: "insensitive",
          },
          OR: [
            { reviewRequestId: null },
            { reviewRequest: { is: { assessmentId: null } } },
          ],
        },
        select: { id: true },
      });

      if (ambiguous) {
        reject(409, "Historical managed review association is unresolved.");
      }

      const reversals: Array<{
        assignmentId: number;
        eventKey: string;
        reversedCredits: number;
      }> = [];

      for (const assignment of assignments) {
        await tx.$executeRaw`
          select pg_advisory_xact_lock(
            ${input.authorizedOrganizationId}::int,
            ${assignment.id}::int
          )
        `;

        const current = await tx.reviewAssignment.findUnique({
          where: { id: assignment.id },
          select: {
            id: true,
            organizationId: true,
            vendorId: true,
            reviewRequestId: true,
            assignmentType: true,
            status: true,
          },
        });

        if (
          !current ||
          current.organizationId !== assignment.organizationId ||
          current.vendorId !== assignment.vendorId ||
          current.reviewRequestId !== assignment.reviewRequestId ||
          current.assignmentType !== assignment.assignmentType ||
          current.status !== assignment.status
        ) {
          reject(409, "Review assignment context changed.");
        }

        const responses = await tx.$queryRaw<Array<{
          organizationId: number | null;
          reviewRequestId: number | null;
          releaseState: string | null;
          intent: string | null;
        }>>`
          select
            "organizationId",
            "reviewRequestId",
            responses->>'releaseState' as "releaseState",
            responses->>'intent' as intent
          from "ReviewResponse"
          where "reviewAssignmentId" = ${current.id}
        `;

        if (
          responses.some(
            (response) =>
              response.organizationId !==
                input.authorizedOrganizationId ||
              response.reviewRequestId !==
                current.reviewRequestId,
          )
        ) {
          reject(409, "Review response association is inconsistent.");
        }

        if (
          responses.some(
            (response) =>
              ["RELEASED", "CONFIRMED"].includes(
                upper(response.releaseState),
              ) ||
              upper(response.intent) === "RELEASE",
          )
        ) {
          reject(409, "A released review cannot be cancelled.");
        }

        const status = upper(current.status);

        const cancelled =
          status === "CANCELLED" || status === "CANCELED";

        if (
          !cancelled &&
          !["PENDING", "IN_PROGRESS", "SUBMITTED"].includes(status)
        ) {
          reject(409, "Review is not eligible for cancellation.");
        }

        const assignmentType = upper(current.assignmentType);

        if (assignmentType === "TRUVERN") {
          const context = {
            organizationId: input.authorizedOrganizationId,
            assignmentId: current.id,
            reviewRequestId: current.reviewRequestId,
            vendorId: assessment.vendorId,
          };

          const credit = await resolveLockedReviewCreditState(
            tx,
            context,
          );

          if (credit.resolution.state === "CONSUMED") {
            reject(409, "Consumed review credits cannot be refunded.");
          }

          if (credit.resolution.state === "RESERVED") {
            if (cancelled) {
              reject(409, "Cancelled review retains an active reservation.");
            }

            const reversal = await reverseReviewCredits(tx, {
              ...context,
              actorUserId: input.actorUserId,
              source: "assessment_portal_cancellation",
              eventKey: credit.resolution.keys.reversal,
              reason: "eligible_pre_release_cancellation",
            });

            if (
              reversal.reused ||
              reversal.reversedCredits !== 1 ||
              reversal.reservedCredits !== 0 ||
              reversal.consumedCredits !== 0 ||
              reversal.eventKey !== credit.resolution.keys.reversal
            ) {
              throw new Error("CANCELLATION_REVERSAL_CONFLICT");
            }

            reversals.push({
              assignmentId: current.id,
              eventKey: reversal.eventKey,
              reversedCredits: reversal.reversedCredits,
            });
          } else if (
            credit.resolution.state !== "UNRESERVED" ||
            !cancelled
          ) {
            reject(409, "Managed review funding state is inconsistent.");
          }
        } else if (
          !["INTERNAL", "CUSTOMER_MANAGED"].includes(assignmentType)
        ) {
          reject(409, "Review assignment type is unresolved.");
        }

        if (!cancelled) {
          const changed = await tx.$executeRaw`
            update "ReviewAssignment"
            set status = 'CANCELLED'
            where id = ${current.id}
              and "organizationId" = ${input.authorizedOrganizationId}
              and "vendorId" = ${assessment.vendorId}
              and "reviewRequestId" = ${current.reviewRequestId}
              and status::text = ${current.status}
          `;

          if (changed !== 1) {
            throw new Error("CANCELLATION_ASSIGNMENT_UPDATE_CONFLICT");
          }

          const changedResponses = await tx.$executeRaw`
            update "ReviewResponse"
            set responses =
              coalesce(responses, '{}'::jsonb)
              || jsonb_build_object(
                'releaseState', 'CANCELLED',
                'cancelledAt', now()::text,
                'cancellationReason',
                'Assessment cancelled from vendor portal lifecycle controls.'
              )
            where "reviewAssignmentId" = ${current.id}
              and "organizationId" = ${input.authorizedOrganizationId}
              and "reviewRequestId" = ${current.reviewRequestId}
          `;

          if (changedResponses !== responses.length) {
            throw new Error("CANCELLATION_RESPONSE_UPDATE_CONFLICT");
          }
        }
      }

      // All associated assignment transitions have succeeded.
      // Keep request cancellation in the same transaction.
      for (const request of requests) {
        const requestStatus = upper(request.status);

        if (
          ["CANCELLED", "CANCELED"].includes(requestStatus)
        ) {
          continue;
        }

        const changedRequest = await tx.reviewRequest.updateMany({
          where: {
            id: request.id,
            assessmentId: assessment.id,
            organizationId: input.authorizedOrganizationId,
            vendorId: assessment.vendorId,
            status: request.status,
          },
          data: {
            status: "CANCELLED",
            updatedAt: new Date(),
          },
        });

        if (changedRequest.count !== 1) {
          throw new Error("CANCELLATION_REQUEST_UPDATE_CONFLICT");
        }
      }

      await tx.assessmentRun.updateMany({
        where: {
          assessmentId: assessment.id,
          organizationId: input.authorizedOrganizationId,
          vendorId: assessment.vendorId,
          status: {
            in: [
              AssessmentStatus.DRAFT,
              AssessmentStatus.LAUNCHED,
              AssessmentStatus.IN_PROGRESS,
              AssessmentStatus.REVIEW_READY,
              AssessmentStatus.UNDER_REVIEW,
            ],
          },
        },
        data: { status: AssessmentStatus.ARCHIVED },
      });

      if (
        assessment.status !== AssessmentStatus.ARCHIVED ||
        assessment.token !== null
      ) {
        const changed = await tx.assessment.updateMany({
          where: {
            id: assessment.id,
            organizationId: input.authorizedOrganizationId,
            vendorId: assessment.vendorId,
            status: assessment.status,
            token: assessment.token,
          },
          data: {
            token: null,
            status: AssessmentStatus.ARCHIVED,
          },
        });

        if (changed.count !== 1) {
          throw new Error("CANCELLATION_ASSESSMENT_UPDATE_CONFLICT");
        }
      }

      return {
        status: 200,
        body: {
          ok: true,
          action: "cancel",
          assessment: {
            id: assessment.id,
            status: AssessmentStatus.ARCHIVED,
            token: null,
            vendorId: assessment.vendorId,
          },
          creditReversals: reversals,
        },
      };
    }, {
      isolationLevel: "ReadCommitted",
      maxWait: 10000,
      timeout: 60000,
    });
  } catch (error) {
    if (error instanceof CancellationRejected) {
      return {
        status: error.status,
        body: { ok: false, error: error.message },
      };
    }

    throw error;
  }
}