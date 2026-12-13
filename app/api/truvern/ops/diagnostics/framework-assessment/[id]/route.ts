
import { findTruvernFrameworkAssessment as __dr9b_findTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { NextResponse } from "next/server";

import { requireOpsAccess } from "@/lib/auth/truvern-governance";
import { prisma } from "@/lib/prisma";
import { submissionCompletenessForResponse } from "@/lib/governance/questionnaires/truvern-questionnaire-applicability";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

export async function GET(
  _request: Request,
  context: RouteContext,
) {
  await requireOpsAccess();

  const { id: rawId } = await context.params;
  const assessmentId = Number(rawId);

  if (
    !Number.isInteger(assessmentId) ||
    assessmentId <= 0
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: "Invalid framework assessment id.",
      },
      {
        status: 400,
      },
    );
  }

  const assessment =
    await __dr9b_findTruvernFrameworkAssessment({
      where: {
        id: assessmentId,
      },
      select: {
        id: true,
        status: true,

        framework: {
          select: {
            id: true,
          },
        },

        organizationId: true,
        vendorId: true,
        assessmentRunId: true,
        reviewAssignmentId: true,

        sentAt: true,
        submittedAt: true,
        readyForReleaseAt: true,
        releasedAt: true,

        responses: {
          select: {
            id: true,
            answer: true,
            metadata: true,
            question: {
              select: {
                id: true,
                control: {
                  select: {
                    controlId: true,
                  },
                },
              },
            },
          },
          orderBy: {
            id: "asc",
          },
        },
      },
    }, prisma);

  if (!assessment) {
    return NextResponse.json(
      {
        ok: false,
        assessmentId,
        error: "Framework assessment not found.",
      },
      {
        status: 404,
      },
    );
  }

  const submissionCompleteness = {
    total: assessment.responses.length,
    complete: 0,
    incomplete: 0,
    answerRequired: 0,
    unresolvedApplicability: 0,
    notApplicableJustificationRequired: 0,
    submissionComplete: false,
  };

  for (const response of assessment.responses) {
    const completeness =
      submissionCompletenessForResponse({
        answer: response.answer,
        metadata: response.metadata,
      });

    if (completeness.complete) {
      submissionCompleteness.complete += 1;
      continue;
    }

    submissionCompleteness.incomplete += 1;

    switch (completeness.reason) {
      case "ANSWER_REQUIRED":
        submissionCompleteness.answerRequired += 1;
        break;

      case "UNRESOLVED_APPLICABILITY":
        submissionCompleteness.unresolvedApplicability += 1;
        break;

      case "NOT_APPLICABLE_JUSTIFICATION_REQUIRED":
        submissionCompleteness.notApplicableJustificationRequired += 1;
        break;

      default:
        throw new Error(
          `Unexpected submission completeness reason: ${String(
            completeness.reason,
          )}`,
        );
    }
  }

  submissionCompleteness.submissionComplete =
    submissionCompleteness.incomplete === 0;

  return NextResponse.json(
    {
      ok: true,

      assessment: {
        id: assessment.id,
        frameworkId: assessment.framework.id,
        organizationId:
          assessment.organizationId ?? null,
        vendorId:
          assessment.vendorId ?? null,
        assessmentRunId:
          assessment.assessmentRunId ?? null,
        reviewAssignmentId:
          assessment.reviewAssignmentId ?? null,

        status: assessment.status,

        sentAt:
          assessment.sentAt ?? null,
        submittedAt:
          assessment.submittedAt ?? null,
        readyForReleaseAt:
          assessment.readyForReleaseAt ?? null,
        releasedAt:
          assessment.releasedAt ?? null,

        responseCount:
          assessment.responses.length,

        submissionCompleteness,

        responseProbe:
          assessment.responses.length > 0
            ? {
                id:
                  assessment.responses[0].id,
                questionId:
                  assessment.responses[0].question.id,
                controlId:
                  assessment.responses[0].question.control.controlId,
                answer:
                  assessment.responses[0].answer ?? null,
                metadata:
                  assessment.responses[0].metadata ?? null,
              }
            : null,
      },

      mutations: {
        assessmentCreated: false,
        assessmentUpdated: false,
        responsesUpdated: false,
        auditWritten: false,
        communicationSent: false,
        tokenChanged: false,
        creditChanged: false,
      },
    },
    {
      status: 200,
    },
  );
}
