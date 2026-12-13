import prisma from "@/lib/prisma";
import {
  resolveLockedReviewCreditState,
} from "@/lib/services/review-credit-ledger-service";

type ReopenAssessmentRunInput = {
  assessmentRunId: number;
  actorUserId: string | null;
};

export type ReopenAssessmentRunResult = {
  status: number;
  body: Record<string, unknown>;
};

function positiveId(value: unknown): value is number {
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

function reject(
  status: number,
  error: string,
): ReopenAssessmentRunResult {
  return {
    status,
    body: { ok: false, error },
  };
}

type ReviewReleaseRow = {
  assignmentId: number;
  releaseState: string | null;
  intent: string | null;
};

export async function reopenAssessmentRun(
  input: ReopenAssessmentRunInput,
): Promise<ReopenAssessmentRunResult> {
  if (!positiveId(input.assessmentRunId)) {
    return reject(400, "Invalid assessment run.");
  }

  if (
    typeof input.actorUserId !== "string" ||
    !input.actorUserId.trim()
  ) {
    return reject(401, "Authentication required.");
  }

  return prisma.$transaction(
    async (tx): Promise<ReopenAssessmentRunResult> => {
      const initial = await tx.assessmentRun.findUnique({
        where: { id: input.assessmentRunId },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          assessmentId: true,
        },
      });

      if (!initial) {
        return reject(404, "Assessment run not found.");
      }

      if (
        !positiveId(initial.organizationId) ||
        !positiveId(initial.vendorId) ||
        !positiveId(initial.assessmentId)
      ) {
        return reject(
          409,
          "Assessment run association cannot be verified.",
        );
      }

      await tx.$executeRaw`
        select pg_advisory_xact_lock(
          1414682179::bigint * 4294967296::bigint +
          ${initial.organizationId}::bigint
        )
      `;

      await tx.$executeRaw`
        select pg_advisory_xact_lock(
          ${initial.organizationId}::int,
          ${initial.id}::int
        )
      `;

      const run = await tx.assessmentRun.findUnique({
        where: { id: initial.id },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          assessmentId: true,
          status: true,
        },
      });

      if (
        !run ||
        run.organizationId !== initial.organizationId ||
        run.vendorId !== initial.vendorId ||
        run.assessmentId !== initial.assessmentId
      ) {
        return reject(
          409,
          "Assessment run context changed.",
        );
      }

      const assessment = await tx.assessment.findUnique({
        where: { id: initial.assessmentId },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
          reviewAssignmentId: true,
        },
      });

      if (
        !assessment ||
        assessment.organizationId !== run.organizationId ||
        assessment.vendorId !== run.vendorId
      ) {
        return reject(
          409,
          "Assessment association is inconsistent.",
        );
      }

      const requests = await tx.reviewRequest.findMany({
        where: {
          assessmentId: assessment.id,
        },
        select: {
          id: true,
          organizationId: true,
          vendorId: true,
        },
        orderBy: { id: "asc" },
      });

      if (
        requests.some(
          (request) =>
            request.organizationId !== run.organizationId ||
            request.vendorId !== run.vendorId,
        )
      ) {
        return reject(
          409,
          "Review request association is inconsistent.",
        );
      }

      const requestIds = requests.map(
        (request) => request.id,
      );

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
          (assignment) =>
            assignment.id === assessment.reviewAssignmentId,
        )
      ) {
        return reject(
          409,
          "Direct review assignment is missing.",
        );
      }

      for (const assignment of assignments) {
        if (
          assignment.organizationId !== run.organizationId ||
          assignment.vendorId !== run.vendorId ||
          assignment.reviewRequestId === null ||
          !requestIds.includes(assignment.reviewRequestId)
        ) {
          return reject(
            409,
            "Review assignment association is inconsistent.",
          );
        }
      }

      // Do not attribute an unlinked managed review to
      // this assessment solely because the vendor matches.

      const ambiguous = await tx.reviewAssignment.findFirst({
        where: {
          organizationId: run.organizationId,
          vendorId: initial.vendorId,
          assignmentType: {
            equals: "TRUVERN",
            mode: "insensitive",
          },
          OR: [
            { reviewRequestId: null },
            {
              reviewRequest: {
                is: { assessmentId: null },
              },
            },
          ],
        },
        select: { id: true },
      });

      if (ambiguous) {
        return reject(
          409,
          "Historical managed review association is unresolved.",
        );
      }

      const managed = assignments.filter(
        (assignment) =>
          upper(assignment.assignmentType) === "TRUVERN",
      );

      // Assessment-level identity is insufficient when
      // multiple runs share the same assessment.

      if (managed.length > 0) {
        const runCount = await tx.assessmentRun.count({
          where: { assessmentId: assessment.id },
        });

        if (runCount !== 1) {
          return reject(
            409,
            "Managed review cannot be attributed to one assessment run.",
          );
        }
      }

      for (const assignment of managed) {
        await tx.$executeRaw`
          select pg_advisory_xact_lock(
            ${run.organizationId}::int,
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
          return reject(
            409,
            "Managed review context changed.",
          );
        }

        const releases = await tx.$queryRaw<ReviewReleaseRow[]>`
          select
            "reviewAssignmentId" as "assignmentId",
            responses->>'releaseState' as "releaseState",
            responses->>'intent' as intent
          from "ReviewResponse"
          where "reviewAssignmentId" = ${current.id}
        `;

        if (
          releases.some((response) => {
            const state = upper(response.releaseState);

            return (
              state === "RELEASED" ||
              state === "CONFIRMED" ||
              upper(response.intent) === "RELEASE"
            );
          })
        ) {
          return reject(
            409,
            "This assessment cannot be reopened because a Truvern governance outcome has already been released or confirmed.",
          );
        }

        const credit = await resolveLockedReviewCreditState(
          tx,
          {
            organizationId: current.organizationId,
            assignmentId: current.id,
            reviewRequestId: current.reviewRequestId,
            vendorId: current.vendorId,
          },
        );

        if (credit.resolution.state === "CONSUMED") {
          return reject(
            409,
            "A consumed managed review cannot be cancelled by assessment reopening.",
          );
        }

        if (credit.resolution.state === "RESERVED") {
          return reject(
            409,
            "Cancel the eligible managed review before reopening this assessment.",
          );
        }

        if (credit.resolution.state !== "UNRESERVED") {
          throw new Error(
            "UNRECOGNIZED_REVIEW_CREDIT_STATE",
          );
        }

        // Reopening is not a review cancellation.
        // Never leave an active managed review unfunded.

        if (
          !["CANCELLED", "CANCELED"].includes(
            upper(current.status),
          )
        ) {
          return reject(
            409,
            "Managed review must be resolved before assessment reopening.",
          );
        }
      }

      const updated = await tx.assessmentRun.updateMany({
        where: {
          id: run.id,
          organizationId: run.organizationId,
          assessmentId: assessment.id,
          vendorId: initial.vendorId,
          status: run.status,
        },
        data: {
          status: "IN_PROGRESS",
          completedAt: null,
        },
      });

      if (updated.count !== 1) {
        throw new Error(
          "ASSESSMENT_REOPEN_UPDATE_CONFLICT",
        );
      }

      return {
        status: 200,
        body: {
          ok: true,
          assessmentRunId: run.id,
          previousStatus: run.status,
          status: "IN_PROGRESS",
          relatedReviewAssignments: managed.map(
            (assignment) => assignment.id,
          ),
          creditReversals: [],
        },
      };
    },
    { isolationLevel: "ReadCommitted" },
  );
}