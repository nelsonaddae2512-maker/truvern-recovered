import type { Prisma } from "@prisma/client";
import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireDbOrganization } from "@/lib/org-db";
import { governanceAuthErrorResponse } from "@/lib/auth/governance-auth-errors";
import { requireGovernanceCapability } from "@/lib/auth/truvern-governance";
import { isCancelledReviewState, lockReviewReleaseLifecycle, readReleaseRequestState } from "@/lib/services/release/review-release-lifecycle";
import { requireReviewAssignmentAccess } from "@/lib/auth/truvern-governance";
import { createReviewResponse, updateReviewResponse } from "@/lib/repositories/review-response-repository";
import {
  updateReviewAssignment,
} from "@/lib/repositories/review-assignment-repository";
import { findReviewRequest } from "@/lib/repositories/review-request-repository";
import { readGovernanceReleaseGateCounts } from "@/lib/repositories/governance-release-gate-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
async function requireApiAuth() {
  const { userId } = await auth();

  if (!userId) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { ok: false, error: "Unauthorized" },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }

  try {
    const org = await requireDbOrganization();

    return {
      ok: true as const,
      userId,
      org,
    };
  } catch {
    return {
      ok: false as const,
      response: NextResponse.json(
        { ok: false, error: "Organization required" },
        { status: 403, headers: { "cache-control": "no-store" } },
      ),
    };
  }
}

type RouteContext = {
  params: Promise<{ id: string }>;
};

function safeStr(v: unknown) {
  return typeof v === "string" ? v.trim() : "";
}

function upper(v: unknown) {
  return safeStr(v).toUpperCase();
}

function safeInt(v: unknown) {
  const n = Number(String(v ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizeIntent(v: unknown) {
  const s = upper(v);
  if (["SAVE_DRAFT", "COMPLETE", "RELEASE"].includes(s)) return s;
  return "SAVE_DRAFT";
}

function normalizeDecision(v: unknown) {
  const s = upper(v);
  if (
    ["PENDING", "APPROVE", "APPROVE_WITH_CONDITIONS", "REJECT", "ESCALATE"].includes(s)
  ) {
    return s;
  }
  return "PENDING";
}

function normalizeRisk(v: unknown) {
  const s = upper(v);
  if (["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(s)) return s;
  return "MEDIUM";
}

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export async function POST(req: Request, ctx: RouteContext) {
  const gate = await requireApiAuth();

  if (!gate.ok) {
    return gate.response;
  }

try {
    const params = await ctx.params;
    const assignmentId = safeInt(params?.id);

    if (!assignmentId) {
      return json(400, { ok: false, error: "Invalid assignment id." });
    }

    const access = await requireReviewAssignmentAccess(assignmentId);

    const body = await req.json().catch(() => ({}));

    const intent = normalizeIntent(body?.intent);
    const findings = safeStr(body?.findings);
    const decision = normalizeDecision(body?.decision);
    const riskLevel = normalizeRisk(body?.riskLevel);
    if (intent === "RELEASE") requireGovernanceCapability(access.actor, "report.release");

    return await prisma.$transaction(async (tx) => {
      await lockReviewReleaseLifecycle(tx, access.assignment.organizationId, assignmentId);
      const assignment =
        await tx.reviewAssignment.findUnique({
          where: {
            id: assignmentId,
          },
        });

      if (!assignment) {
        return json(404, { ok: false, error: "Assignment not found." });
      }

      if (
        assignment.organizationId !== access.assignment.organizationId ||
        (access.actor.role === "TRUVERN_REVIEWER" &&
          (assignment.reviewerUserId !== access.actor.userId || upper(assignment.assignmentType) !== "TRUVERN"))
      ) return json(403, { ok: false, error: "Review assignment authority changed." });

      const assignmentType = upper(assignment.assignmentType);
      if (isCancelledReviewState(assignment.status) || await readReleaseRequestState(tx, assignment) !== "OPEN") {
        return json(409, { ok: false, error: "Review cancellation or request context blocks outcome updates." });
      }

      const requestId = assignment.reviewRequestId;

      if (!requestId) {
        return json(409, {
          ok: false,
          error: "Review assignment is missing a review request.",
        });
      }
      const reviewRequest =
        await findReviewRequest({
          where: {
            id: requestId,
          },
        }, tx);

      if (!reviewRequest) {
        return json(404, { ok: false, error: "Review request not found." });
      }

      const releaseState =
    intent === "RELEASE"
      ? "RELEASED"
      : intent === "COMPLETE"
        ? "COMPLETED"
        : "DRAFT";

      const assignmentStatus =
        intent === "SAVE_DRAFT" ? "IN_PROGRESS" : "SUBMITTED";

      const nowIso = new Date().toISOString();
      const existing =
        await tx.reviewResponse.findFirst({
          where: { reviewAssignmentId: assignmentId },
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        });
      if (existing && (existing.organizationId !== assignment.organizationId || existing.reviewRequestId !== requestId)) {
        return json(409, { ok: false, error: "Review response scope conflict." });
      }
      const existingResponses =
        existing?.responses &&
        typeof existing.responses === "object" &&
        !Array.isArray(existing.responses)
          ? (existing.responses as Record<string, any>)
          : {};
      if (intent === "RELEASE") {
        const gateRows =
          await readGovernanceReleaseGateCounts(
            assignmentId, tx,
          );

        const totalPackages =
          Number(gateRows?.[0]?.totalPackages ?? 0);

        const readyPackages =
          Number(gateRows?.[0]?.readyPackages ?? 0);

        const blockedPackages =
          Number(gateRows?.[0]?.blockedPackages ?? 0);

        const responseBlocked =
          existingResponses?.releaseBlocked === true ||
          upper(existingResponses?.releaseState) === "BLOCKED";

        const packageGateReady =
          totalPackages === 0 ||
          (
            readyPackages === totalPackages &&
            blockedPackages === 0
          );

        if (responseBlocked || !packageGateReady) {
          return json(409, {
            ok: false,
            error:
              "Governance release is blocked until all required remediation, evidence, attestations, and release-readiness checks are resolved.",
            releaseBlocked: true,
            releaseGate: {
              totalPackages,
              readyPackages,
              blockedPackages,
            },
          });
        }
      }

      const incomingStructuredAssessment =
        body?.structuredAssessment &&
        typeof body.structuredAssessment === "object"
          ? body.structuredAssessment
          : {};

      const existingStructuredAssessment =
        existingResponses?.structuredAssessment &&
        typeof existingResponses.structuredAssessment === "object"
          ? existingResponses.structuredAssessment
          : {};

      const mergedStructuredAssessment = {
        ...existingStructuredAssessment,
        ...incomingStructuredAssessment,
      };

      const resolvedExecutiveSummary =
        safeStr(body?.executiveSummary) ||
        safeStr(mergedStructuredAssessment?.executiveSummary) ||
        safeStr(existingResponses?.executiveSummary) ||
        safeStr(existingResponses?.truvernReviewerIntelligence?.executiveSummary) ||
        "";

      const resolvedFinalAssessment =
        safeStr(body?.finalAssessment) ||
        safeStr(body?.finalRecommendation) ||
        safeStr(mergedStructuredAssessment?.finalAssessment) ||
        safeStr(mergedStructuredAssessment?.finalRecommendation) ||
        safeStr(existingResponses?.finalAssessment) ||
        safeStr(existingResponses?.finalRecommendation) ||
        safeStr(existingResponses?.truvernReviewerIntelligence?.finalAssessment) ||
        safeStr(existingResponses?.truvernReviewerIntelligence?.finalRecommendation) ||
        "";

      const resolvedConditionsAndFollowUps = Array.isArray(body?.conditionsAndFollowUps)
        ? body.conditionsAndFollowUps
        : Array.isArray(mergedStructuredAssessment?.conditionsAndFollowUps)
          ? mergedStructuredAssessment.conditionsAndFollowUps
          : Array.isArray(existingResponses?.conditionsAndFollowUps)
            ? existingResponses.conditionsAndFollowUps
            : Array.isArray(existingResponses?.truvernReviewerIntelligence?.followUps)
              ? existingResponses.truvernReviewerIntelligence.followUps
              : [];

      const responses = {
        ...existingResponses,
        schema: "truvern.vendor_review_response.v1",
        intent,
        assignmentType,
        decision,
        riskLevel,
        releaseState,
        findings,
        structuredAssessment: {
          ...mergedStructuredAssessment,
          executiveSummary: resolvedExecutiveSummary,
          finalAssessment: resolvedFinalAssessment,
          finalRecommendation: resolvedFinalAssessment,
          conditionsAndFollowUps: resolvedConditionsAndFollowUps,
        },
        savedAt: nowIso,
        completedAt: intent === "COMPLETE" ? nowIso : existingResponses?.completedAt ?? null,
        releasedAt: intent === "RELEASE" ? nowIso : existingResponses?.releasedAt ?? null,
      };

  const existingReleaseState = upper(
    existingResponses?.releaseState,
  );

  const releasedOrConfirmed =
    existingReleaseState === "RELEASED" ||
    existingReleaseState === "CONFIRMED";

  if (releasedOrConfirmed || isCancelledReviewState(existingReleaseState)) {
    return json(409, {
      ok: false,
      error:
        existingReleaseState === "CONFIRMED"
          ? "Confirmed Truvern outcomes are locked."
          : "Released Truvern outcomes are awaiting customer confirmation and cannot be edited.",
    });
  }
      const responsesJson =
        JSON.parse(
          JSON.stringify(responses),
        ) as Prisma.InputJsonValue;

      let responseId: number | null = null;

      if (existing?.id) {
        const updatedResponse =
          await updateReviewResponse({
            id: existing.id,
            data: {
              responses: responsesJson,
              draftSavedAt:
                intent === "SAVE_DRAFT"
                  ? new Date()
                  : existing.draftSavedAt,
              submittedAt:
                intent === "COMPLETE" || intent === "RELEASE"
                  ? new Date()
                  : existing.submittedAt,
              updatedAt: new Date(),
            },
            select: {
              id: true,
            },
          }, tx);
        responseId = updatedResponse.id;
      } else {
        const insertedResponse =
          await createReviewResponse({
            data: {
              organizationId: reviewRequest.organizationId,
              reviewRequestId: reviewRequest.id,
              reviewAssignmentId: assignmentId,
              responses: responsesJson,
              draftSavedAt:
                intent === "SAVE_DRAFT"
                  ? new Date()
                  : null,
              submittedAt:
                intent === "COMPLETE" || intent === "RELEASE"
                  ? new Date()
                  : null,
            },
            select: {
              id: true,
            },
          }, tx);
        responseId = insertedResponse.id;
      }
      const assignmentNow = new Date();

      await updateReviewAssignment({
        where: {
          id: assignmentId,
        },
        data: {
          status: assignmentStatus,
          startedAt:
            assignment.startedAt ?? assignmentNow,
          submittedAt:
            assignmentStatus === "SUBMITTED"
              ? assignmentNow
              : assignment.submittedAt,
        },
      }, tx);

      return json(200, {
        ok: true,
        responseId,
        intent,
        assignmentStatus,
        displayStatus:
          intent === "RELEASE"
            ? "RELEASED"
            : intent === "COMPLETE"
              ? "COMPLETED"
              : "IN_PROGRESS",
        releaseState,
        decision,
        riskLevel,
      });
    }, { isolationLevel: "ReadCommitted" });
  } catch (error: any) {
    const authorizationFailure = governanceAuthErrorResponse(error);
    if (authorizationFailure) return authorizationFailure;
    return json(500, {
      ok: false,
      error: safeStr(error?.message) || "Failed to save review response.",
    });
  }
}









