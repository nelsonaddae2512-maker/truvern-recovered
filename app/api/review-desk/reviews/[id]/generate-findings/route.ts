import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import {
  requireGovernanceCapability,
  requireReviewAssignmentAccess,
  requireReviewerAccess,
} from "@/lib/auth/truvern-governance";
import {
  governanceAuthErrorResponse,
} from "@/lib/auth/governance-auth-errors";
import prisma from "@/lib/prisma";
import { resolveOrganizationPlanTier } from "@/lib/billing/organization-plan";
import { isTruvernOperator } from "@/lib/truvern-ops-access";
import { deriveCanonicalGovernanceOutcome, runGovernanceIntelligence } from "@/lib/governance/intelligence/governance-intelligence-engine";
import { normalizeFrameworkAssessmentFindingsInput } from "@/lib/governance/framework-assessment-findings-input";
import { findTruvernFrameworkAssessments } from "@/lib/repositories/truvern-framework-assessment-repository";
import { buildCanonicalGovernanceArtifact } from "@/lib/governance/canonical-governance-artifact";
import type { TruvernScoringInput } from "@/lib/governance/scoring-engine";
import { createReviewResponse, findLatestReviewResponse, updateReviewResponse } from "@/lib/repositories/review-response-repository";
import { findReviewAssignment, updateReviewAssignment } from "@/lib/repositories/review-assignment-repository";
import { findVendor } from "@/lib/repositories/vendor-repository";
import { findReviewRequest } from "@/lib/repositories/review-request-repository";
import { findAssessmentAnswers } from "@/lib/repositories/assessment-answer-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

type Props = {
  params: Promise<{ id: string }> | { id: string };
};

function asArray(value: any): any[] {
  return Array.isArray(value) ? value : [];
}

function meaningfulNarrative(value: unknown) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  if (text.toLowerCase() === "not recorded.") return "";
  if (text.toLowerCase() === "not recorded") return "";
  return text;
}

function synthesizeExecutiveSummary(intelligence: any, vendorName: string) {
  const existing = meaningfulNarrative(intelligence?.executiveSummary);
  if (existing) return existing;

  const findings = Array.isArray(intelligence?.findings) ? intelligence.findings : [];
  const findingCount = findings.length;
  const riskLevel = String(intelligence?.score?.riskLevel || "UNKNOWN").toUpperCase();
  const score = intelligence?.score?.percent ?? intelligence?.score?.score ?? null;

  return `${vendorName || "The vendor"} was assessed through Truvern governance intelligence. The review produced ${findingCount} governance finding${findingCount === 1 ? "" : "s"} with an overall residual risk level of ${riskLevel}${score !== null ? ` and score of ${score}` : ""}. Reviewer validation should focus on evidence completeness, remediation readiness, attestation requirements, and release conditions before final approval.`;
}

function synthesizeFinalAssessment(intelligence: any, vendorName: string) {
  const existing =
    meaningfulNarrative(intelligence?.finalRecommendation) ||
    meaningfulNarrative(intelligence?.recommendation);

  if (existing) return existing;

  const recommendation = String(intelligence?.recommendation || "APPROVE").toUpperCase();
  const riskLevel = String(intelligence?.score?.riskLevel || "UNKNOWN").toUpperCase();
  const followUps = Array.isArray(intelligence?.followUps) ? intelligence.followUps.length : 0;

  return `Final governance assessment for ${vendorName || "this vendor"}: ${recommendation}. Residual risk is ${riskLevel}. ${followUps} release condition${followUps === 1 ? "" : "s"} or follow-up item${followUps === 1 ? "" : "s"} should be reviewed before the governance outcome is finalized.`;
}

function cleanNarrativeText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function usefulLine(value: unknown) {
  const text = cleanNarrativeText(value)
    .replace(/^Remediation:\s*/i, "")
    .replace(/^[•\-–—*]\s*/i, "")
    .replace(/^Follow-up:\s*/i, "")
    .replace(/^Condition:\s*/i, "")
    .replace(/^[•\-–—*]\s*/i, "")
    .trim();

  if (!text) return "";
  if (/^not recorded\.?$/i.test(text)) return "";
  if (/^executive summary$/i.test(text)) return "";
  if (/^final assessment$/i.test(text)) return "";
  if (/^submitted questionnaire review$/i.test(text)) return "";
  if (/^assessment id:/i.test(text)) return "";
  if (/^submitted answers reviewed:/i.test(text)) return "";

  return text;
}

function uniqueCleanLines(values: unknown[]) {
  const seen = new Set<string>();
  const rows: string[] = [];

  for (const value of values) {
    const text = usefulLine(value);
    if (!text) continue;

    const key = text.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    rows.push(text);
  }

  return rows.filter((line) => {
    const lower = line.toLowerCase();
    return (
      !lower.includes("vendor profile and submitted assessment indicate") &&
      !lower.includes("no immediate critical blockers") &&
      !lower.includes("recommended governance outcome") &&
      !lower.includes("decision recommendation:") &&
      !lower.includes("residual risk classification:") &&
      !lower.includes("assessment completion timestamp")
    );
  });
}

function buildStructuredGovernanceNarratives(intelligence: any, vendorName: string) {
  const findings = Array.isArray(intelligence?.findings) ? intelligence.findings : [];
  const rawFollowUps = Array.isArray(intelligence?.followUps) ? intelligence.followUps : [];
  const riskLevel = String(intelligence?.score?.riskLevel || "UNKNOWN").toUpperCase();
  const decision = String(intelligence?.recommendation || "APPROVE").toUpperCase();

  const followUps = [
    "Continue periodic governance monitoring.",
    "Maintain evidence and operational control documentation.",
    "Notify customers of material operational or security changes when applicable.",
  ];

  const executiveSummary =
    cleanNarrativeText(intelligence?.executiveSummary) ||
    `${vendorName || "The vendor"} completed a Truvern governance assessment review for operational, security, and vendor risk evaluation.

Decision: ${decision}
Residual risk assessment: ${riskLevel}

The review identified ${findings.length} governance finding${findings.length === 1 ? "" : "s"} requiring reviewer validation, evidence review, remediation tracking, or governance acceptance before final release.`;

  const finalAssessment =
    cleanNarrativeText(intelligence?.finalRecommendation) ||
    cleanNarrativeText(intelligence?.recommendation) ||
    `This assessment was reviewed through Truvern governance workflows using submitted assessment materials, vendor operational context, evidence documentation, and risk evaluation procedures.

Submitted questionnaire answers reviewed: ${Array.isArray(intelligence?.responses) ? intelligence.responses.length : "available"}.

Based on the available assessment information and governance review process, Truvern determined that the current recommendation and residual risk classification accurately reflect the vendor's present operational and risk posture.

This assessment outcome is prepared for governance release and customer consumption.`;

  return {
    executiveSummary,
    finalAssessment,
    finalRecommendation: finalAssessment,
    followUps,
    conditionsAndFollowUps: followUps,
    boardSummary: executiveSummary,
    customerSummary: finalAssessment,
    governanceDecisionNarrative: `Decision: ${decision}. Residual risk: ${riskLevel}.`,
  };
}

function normalizeAssessmentAnswerValue(
  valueJson: unknown,
  value: unknown,
): TruvernScoringInput["answer"] {
  const candidate =
    valueJson ??
    value ??
    null;

  if (
    candidate === null ||
    candidate === undefined
  ) {
    return null;
  }

  if (
    typeof candidate === "string" ||
    typeof candidate === "number" ||
    typeof candidate === "boolean"
  ) {
    return candidate;
  }

  if (Array.isArray(candidate)) {
    return candidate.filter(
      (item): item is string =>
        typeof item === "string",
    );
  }

  if (typeof candidate === "object") {
    return JSON.parse(
      JSON.stringify(candidate),
    ) as Record<string, unknown>;
  }

  return String(candidate);
}
function extractResponses(payload: any): TruvernScoringInput[] {
  const candidates = [
    payload?.answers,
    payload?.responses,
    payload?.vendorAnswers,
    payload?.questionnaireResponses,
    payload?.assessmentResponses,
    payload?.submittedAnswers,
    payload?.items,
  ];

  const raw = candidates.find((value) => Array.isArray(value)) ?? [];

  return asArray(raw).map((item: any, index: number) => {
    const question = item?.question ?? item?.assessmentQuestion ?? item;

    return {
      questionId: item?.questionId ?? question?.id ?? index + 1,
      controlId:
        item?.controlId ??
        item?.controlKey ??
        question?.controlId ??
        question?.controlKey ??
        question?.controlCode ??
        null,
      controlCode:
        item?.controlCode ??
        question?.controlCode ??
        question?.control ??
        null,
      family:
        item?.family ??
        question?.family ??
        question?.category ??
        null,
      prompt:
        item?.prompt ??
        item?.questionText ??
        question?.prompt ??
        question?.text ??
        question?.title ??
        null,
      answer:
        item?.answer ??
        item?.value ??
        item?.response ??
        item?.selectedOption ??
        null,
      score: typeof item?.score === "number" ? item.score : null,
      maxScore: typeof item?.maxScore === "number" ? item.maxScore : null,
      weight:
        typeof item?.weight === "number"
          ? item.weight
          : typeof question?.weight === "number"
            ? question.weight
            : 1,
      requiresEvidence:
        Boolean(item?.requiresEvidence ?? question?.requiresEvidence ?? false),
      requiresAttestation:
        Boolean(item?.requiresAttestation ?? question?.requiresAttestation ?? false),
      evidence:
        item?.evidence ??
        item?.evidenceFiles ??
        item?.uploadedFiles ??
        null,
    };
  });
}

export async function POST(_request: Request, props: Props) {
  try {
    const actor = await requireReviewerAccess();

    requireGovernanceCapability(
      actor,
      "finding.manage",
    );
    const resolved = await props.params;
    const assignmentId = Number(resolved.id);

    if (!Number.isFinite(assignmentId) || assignmentId <= 0) {
      return NextResponse.json({ ok: false, error: "Review assignment id required." }, { status: 400 });
    }

    await requireReviewAssignmentAccess(
      assignmentId,
    );

    const assignment = await findReviewAssignment({
      where: {
        id: assignmentId,
      },
      select: {
        id: true,
        organizationId: true,
        vendorId: true,
        reviewRequestId: true,
        assignmentType: true,
      },
    });
    if (!assignment) {
      return NextResponse.json(
        { ok: false, error: "Review assignment not found." },
        { status: 404 },
      );
    }

    if (
      actor.role !== "OPS" &&
      actor.organizationId !== assignment.organizationId
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: "You do not have access to this review assignment.",
        },
        { status: 403 },
      );
    }

    const canManageTruvernReview =
      await isTruvernOperator();

    const orgTier =
      await resolveOrganizationPlanTier(
        Number(assignment.organizationId),
      );

    const canUseFindingsEngine =
      canManageTruvernReview ||
      orgTier === "PRO" ||
      orgTier === "ENTERPRISE";

    if (!canUseFindingsEngine) {
      return NextResponse.json(
        {
          ok: false,
          code: "UPGRADE_REQUIRED",
          error:
            "Automated findings generation is available on Truvern Pro and Enterprise plans.",
        },
        { status: 403 },
      );
    }

    const assignmentType =
      String(assignment.assignmentType || "")
        .trim()
        .toUpperCase();

    const isTruvernReview =
      assignmentType === "TRUVERN";

    const isInternalReview =
      assignmentType === "INTERNAL";

    if (!isTruvernReview && !isInternalReview) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Findings generation is available for Truvern expert reviews and Pro internal governance reviews.",
        },
        { status: 409 },
      );
    }

    const latestResponse = assignment
      ? await findLatestReviewResponse(assignmentId)
      : null;

    const vendor = assignment
      ? await findVendor({
          where: {
            id: assignment.vendorId,
          },
          select: {
            name: true,
          },
        })
      : null;

    const row = assignment
      ? {
          assignmentId: assignment.id,
          organizationId: assignment.organizationId,
          reviewRequestId: assignment.reviewRequestId,
          vendorId: assignment.vendorId,
          vendorName: vendor?.name ?? null,
          responseId: latestResponse?.id ?? null,
          responses: latestResponse?.responses ?? {},
        }
      : null;

    if (!row) {
      return NextResponse.json({ ok: false, error: "Review assignment not found." }, { status: 404 });
    }

    const reviewRequest =
      row.reviewRequestId
        ? await findReviewRequest({
            where: {
              id: row.reviewRequestId,
            },
            select: {
              id: true,
              assessmentId: true,
              vendorId: true,
              organizationId: true,
            },
          })
        : null;

    const linkedAssessmentId =
      Number(reviewRequest?.assessmentId ?? 0) > 0
        ? Number(reviewRequest?.assessmentId)
        : null;

    const assessmentAnswerRows =
      linkedAssessmentId
        ? await findAssessmentAnswers({
            where: {
              assessmentId: linkedAssessmentId,
              assessment: {
                is: {
                  vendorId: row.vendorId,
                  organizationId: row.organizationId,
                },
              },
            },
            select: {
              id: true,
              assessmentId: true,
              questionId: true,
              value: true,
              valueJson: true,
              riskImpact: true,
              question: {
                select: {
                  id: true,
                  text: true,
                  description: true,
                  category: true,
                },
              },
            },
            orderBy: {
              id: "asc",
            },
            take: 500,
          })
        : [];

    const frameworkAssessments =
      await findTruvernFrameworkAssessments({
        where: {
          reviewAssignmentId: assignmentId,
          status: "SUBMITTED",
          vendorId: row.vendorId,
          organizationId: row.organizationId,
        },
        include: {
          responses: {
            include: {
              question: {
                include: {
                  control: true,
                },
              },
            },
            orderBy: {
              id: "asc",
            },
          },
        },
        orderBy: [
          { submittedAt: "desc" },
          { id: "desc" },
        ],
        take: 1,
      });

    const frameworkAssessment =
      frameworkAssessments[0] ?? null;

    const frameworkScoringResponses: TruvernScoringInput[] =
      frameworkAssessment
        ? normalizeFrameworkAssessmentFindingsInput(
            frameworkAssessment.responses,
          )
        : [];
    const assessmentScoringResponses: TruvernScoringInput[] =
      assessmentAnswerRows.map((answer) => ({
        questionId:
          answer.questionId ??
          answer.question?.id ??
          answer.id,
        family:
          answer.question?.category ??
          null,
        prompt:
          answer.question?.text ??
          answer.question?.description ??
          null,
        answer: normalizeAssessmentAnswerValue(
          answer.valueJson,
          answer.value,
        ),
      }));
    const responsePayload =
      row.responses &&
      typeof row.responses === "object" &&
      !Array.isArray(row.responses)
        ? (row.responses as Record<string, any>)
        : {};
    const legacyScoringResponses =
      extractResponses(responsePayload);

    const scoringResponses =
      assessmentScoringResponses.length > 0
        ? assessmentScoringResponses
        : frameworkScoringResponses.length > 0
          ? frameworkScoringResponses
          : legacyScoringResponses;

    const scoringSource =
      assessmentScoringResponses.length > 0
        ? "ASSESSMENT_ANSWERS"
        : frameworkScoringResponses.length > 0
          ? "FRAMEWORK_ASSESSMENT_RESPONSES"
          : legacyScoringResponses.length > 0
            ? "LEGACY_REVIEW_RESPONSE"
            : "NONE";

    if (scoringResponses.length === 0) {
      return NextResponse.json(
        { ok: false, error: "No questionnaire responses found for intelligence generation." },
        { status: 400 },
      );
    }

    const intelligence = runGovernanceIntelligence({
      assessmentId:
        linkedAssessmentId ??
        frameworkAssessment?.id ??
        assignmentId,
      vendorName: row.vendorName || "Vendor",
      frameworkName: "Truvern Governance Review",
      responses: scoringResponses,
    });

    const synthesizedExecutiveSummary = synthesizeExecutiveSummary(intelligence, row.vendorName || "Vendor");
    const synthesizedFinalAssessment = synthesizeFinalAssessment(intelligence, row.vendorName || "Vendor");
    const structuredNarratives = buildStructuredGovernanceNarratives(
      {
        ...intelligence,
        executiveSummary: synthesizedExecutiveSummary,
        finalRecommendation: synthesizedFinalAssessment,
      },
      row.vendorName || "Vendor",
    );

    const canonicalFindings = (
      Array.isArray(intelligence.findings)
        ? intelligence.findings
        : []
    ).map((finding: any) => {
      const requiredEvidence =
        Array.isArray(finding?.requiredEvidence)
          ? finding.requiredEvidence.filter(Boolean)
          : [];

      const requiredAttestation =
        Array.isArray(finding?.requiredAttestation)
          ? finding.requiredAttestation.filter(Boolean)
          : [];

      return {
        ...finding,
        remediationRequired:
          typeof finding?.remediationRequired === "boolean"
            ? finding.remediationRequired
            : requiredEvidence.length > 0,
        attestationRequired:
          typeof finding?.attestationRequired === "boolean"
            ? finding.attestationRequired
            : requiredAttestation.length > 0,
        requiredEvidence,
        requiredAttestation,
      };
    });

    const canonicalOutcome = deriveCanonicalGovernanceOutcome({
      baseRiskLevel: intelligence?.score?.riskLevel ?? null,
      findings: canonicalFindings,
    });
    const canonicalGovernanceArtifact = buildCanonicalGovernanceArtifact({
      executiveSummary: structuredNarratives.executiveSummary,
      finalAssessment: structuredNarratives.finalAssessment,
      finalRecommendation: structuredNarratives.finalRecommendation,
      decision: canonicalOutcome.recommendation,
      riskLevel: canonicalOutcome.riskLevel,
      findings: canonicalFindings,
      conditionsAndFollowUps: canonicalOutcome.followUps,
      boardSummary: structuredNarratives.boardSummary,
      customerSummary: structuredNarratives.customerSummary,
    });



  const persistedReviewerIntelligence = {
    schema: "truvern.reviewer_intelligence.v1",
    generatedAt: new Date().toISOString(),
    assessmentId: intelligence.assessmentId ?? null,
    vendorName: intelligence.vendorName,
    frameworkName: intelligence.frameworkName,
    score: intelligence.score,
    findings: canonicalFindings,
    remediationRequired: canonicalOutcome.remediationRequired,
    attestationRequired: canonicalOutcome.attestationRequired,
    recommendation: canonicalOutcome.recommendation,
    executiveSummary: structuredNarratives.executiveSummary,
    finalAssessment: structuredNarratives.finalAssessment,
    finalRecommendation: structuredNarratives.finalRecommendation,
    followUps: canonicalOutcome.followUps,
    conditionsAndFollowUps: canonicalOutcome.followUps,
    boardSummary: structuredNarratives.boardSummary,
    customerSummary: structuredNarratives.customerSummary,
    governanceDecisionNarrative: structuredNarratives.governanceDecisionNarrative,
    metrics: intelligence.metrics ?? {},
  };

    const mergedResponses = {
      ...responsePayload,
      truvernReviewerIntelligence: persistedReviewerIntelligence,
      executiveSummary: canonicalGovernanceArtifact.executiveSummary,
      finalRecommendation: canonicalGovernanceArtifact.finalRecommendation,
      finalAssessment: canonicalGovernanceArtifact.finalAssessment,
      conditionsAndFollowUps: canonicalGovernanceArtifact.conditionsAndFollowUps,
      boardSummary: structuredNarratives.boardSummary,
      customerSummary: structuredNarratives.customerSummary,
      governanceDecisionNarrative: structuredNarratives.governanceDecisionNarrative,
      canonicalGovernanceArtifact,
      intelligenceInput: {
        source: scoringSource,
        reviewRequestId:
          row.reviewRequestId ?? null,
        assessmentId:
          linkedAssessmentId,
        frameworkAssessmentId:
          frameworkAssessment?.id ?? null,
        assessmentAnswerCount:
          assessmentScoringResponses.length,
        frameworkResponseCount:
          frameworkScoringResponses.length,
        legacyResponseCount:
          legacyScoringResponses.length,
      },
      findings: persistedReviewerIntelligence.findings,
    };
    const mergedResponsesJson =
      JSON.parse(
        JSON.stringify(mergedResponses),
      ) as Prisma.InputJsonValue;

    await prisma.$transaction(async (tx) => {
      if (row.responseId) {
        await updateReviewResponse(
          {
            id: row.responseId,
            data: {
              responses: mergedResponsesJson,
            },
          },
          tx,
        );
      } else {
        await createReviewResponse(
          {
            data: {
              organizationId: assignment.organizationId,
              reviewRequestId: row.reviewRequestId ?? null,
              reviewAssignmentId: assignmentId,
              responses: mergedResponsesJson,
              draftSavedAt: new Date(),
            },
          },
          tx,
        );
      }

      await updateReviewAssignment(
        {
          where: {
            id: assignmentId,
          },
          data: {
            riskLevel: canonicalOutcome.riskLevel,
            decision: canonicalOutcome.recommendation,
            findings: JSON.stringify(
              canonicalFindings,
              null,
              2,
            ),
          },
        },
        tx,
      );
    });

    return NextResponse.json({
      ok: true,
      assignmentId,
      recommendation: canonicalOutcome.recommendation,
      riskLevel: canonicalOutcome.riskLevel,
      score: intelligence.score.percent,
      findings: intelligence.findings.length,
      followUps: canonicalOutcome.followUps.length,
    });
  } catch (error: any) {
    const authResponse =
      governanceAuthErrorResponse(error);

    if (authResponse) {
      return authResponse;
    }

    return NextResponse.json(
      { ok: false, error: String(error?.message || "Failed to generate governance intelligence.") },
      { status: 500 },
    );
  }
}
