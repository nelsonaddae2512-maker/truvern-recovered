import type { EvidenceRequestKind, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { governanceAuthErrorResponse } from "@/lib/auth/governance-auth-errors";
import {
  requireGovernanceCapability,
  requireReviewAssignmentAccess,
  requireReviewerAccess,
} from "@/lib/auth/truvern-governance";
import prisma from "@/lib/prisma";
import { findLatestReviewResponse } from "@/lib/repositories/review-response-repository";
import { findReviewAssignment } from "@/lib/repositories/review-assignment-repository";
import { createEvidenceRequest, findEvidenceRequests, updateEvidenceRequest } from "@/lib/repositories/evidence-request-repository";
import { findRemediationPackages, updateRemediationPackage, upsertRemediationPackage } from "@/lib/repositories/remediation-package-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

type Props = {
  params: Promise<{ id: string }> | { id: string };
};

function safeStr(value: unknown) {
  return String(value ?? "").trim();
}

function safeJson(value: unknown): any {
  if (!value) return {};
  if (typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeKind(input: unknown) {
  const value = safeStr(input).toUpperCase();

  if (value.includes("SOC")) return "SOC2";
  if (value.includes("ISO")) return "ISO27001";
  if (value.includes("POLICY") || value.includes("PROCEDURE")) return "POLICY";
  if (value.includes("PEN") || value.includes("PENTEST")) return "PEN_TEST";
  if (value.includes("BCP") || value.includes("DR") || value.includes("DISASTER")) return "BCP_DRP";
  if (value.includes("DPIA") || value.includes("PRIVACY")) return "DPIA";

  return "OTHER";
}

function findingTitleCore(value: string) {
  return safeStr(value)
    .replace(/^vendor must resolve:\s*/i, "")
    .replace(/^[A-Z0-9- /]+:\s*/i, "")
    .replace(/\.$/, "")
    .trim()
    .toLowerCase();
}

async function cancelSiblingAutoRequests(
  vendorId: number,
  keepEvidenceRequestId: number,
  packageTitle: string,
) {
  const core = findingTitleCore(packageTitle);
  if (!core) return;

  const siblings = await findEvidenceRequests({
    where: {
      vendorId,
      id: {
        not: keepEvidenceRequestId,
      },
      status: "REQUESTED",
      notes: {
        startsWith: "Auto-created by Truvern Findings Engine",
      },
      title: {
        contains: core,
        mode: "insensitive",
      },
    },
    select: {
      id: true,
      notes: true,
    },
  });

  if (siblings.length === 0) {
    return;
  }

  await Promise.all(
    siblings.map((sibling) =>
      updateEvidenceRequest({
        where: {
          id: sibling.id,
        },
        data: {
          status: "CANCELLED",
          notes:
            `${sibling.notes ?? ""} | Superseded by grouped remediation package.`,
        },
      }),
    ),
  );
}
const CONTROL_TRANSLATIONS: Record<string, { title: string; reason: string }> = {
  "AC-2": {
    title: "Document how user accounts are managed",
    reason: "We need evidence that user accounts are created, reviewed, modified, and removed through a controlled process.",
  },
  "IA-2": {
    title: "Show how accounts are protected with multi-factor authentication",
    reason: "We need evidence that important accounts are protected from unauthorized access.",
  },
  "CM-3": {
    title: "Document how system changes are managed",
    reason: "We need evidence that system changes are reviewed, approved, tested, and tracked.",
  },
  "SI-2": {
    title: "Show how vulnerabilities are identified and remediated",
    reason: "We need evidence that security issues are tracked and remediated within a defined process.",
  },
  "CA-2": {
    title: "Provide evidence of security assessment activities",
    reason: "We need evidence that your security controls are periodically reviewed or tested.",
  },
  "PL-2": {
    title: "Upload your information security policy",
    reason: "We need evidence that your security expectations and governance practices are documented.",
  },
  "PM-9": {
    title: "Describe how security governance responsibilities are assigned",
    reason: "We need evidence that security responsibilities are assigned to appropriate owners.",
  },
  "IR-4": {
    title: "Document your incident response process",
    reason: "We need evidence that security incidents are identified, escalated, handled, and reviewed through a documented process.",
  },
  "CP-2": {
    title: "Provide your business continuity and disaster recovery plans",
    reason: "We need evidence that your organization can continue or recover critical operations during disruption.",
  },
  "AU-6": {
    title: "Show how security logs are reviewed",
    reason: "We need evidence that security logs and monitoring alerts are reviewed and escalated when needed.",
  },
};

function mappedControlsFromText(value: string) {
  return Array.from(
    new Set(
      safeStr(value)
        .match(/\b[A-Z]{2}-\d+(?:\([a-z0-9]+\))?\b/g) ?? [],
    ),
  );
}

function vendorTitleForPlan(title: string, evidence: string[]) {
  const controls = mappedControlsFromText(`${title} ${evidence.join(" ")}`);
  const translated = controls.map((control) => CONTROL_TRANSLATIONS[control]?.title).filter(Boolean);

  if (translated.length === 1) return translated[0];

  if (translated.some((item) => item.toLowerCase().includes("incident response"))) {
    return "Document your incident response process";
  }

  if (translated.some((item) => item.toLowerCase().includes("vulnerabilities"))) {
    return "Show how vulnerabilities are identified and remediated";
  }

  if (translated.some((item) => item.toLowerCase().includes("security policy"))) {
    return "Provide your security policy and governance documentation";
  }

  if (translated.length > 1) {
    return translated[0];
  }

  return safeStr(title)
    .replace(/^vendor must resolve:\s*/i, "")
    .replace(/^[A-Z0-9- /]+:\s*/i, "")
    .replace(/\b[A-Z]{2}-\d+(?:\([a-z0-9]+\))?\b/g, "")
    .replace(/[:/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "Provide remediation evidence requested by Truvern";
}

function vendorSummaryForPlan(title: string, evidence: string[]) {
  const controls = mappedControlsFromText(`${title} ${evidence.join(" ")}`);
  const reasons = controls.map((control) => CONTROL_TRANSLATIONS[control]?.reason).filter(Boolean);

  if (reasons.length > 0) return Array.from(new Set(reasons)).join(" ");

  return "Truvern could not verify this control area from the submitted questionnaire and needs additional evidence before the review can be completed.";
}
function packageSourceKey(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 180);
}

function dueDateFor(plan: any) {
  const severity = safeStr(plan?.severity ?? plan?.riskLevel ?? plan?.risk).toUpperCase();
  const days =
    severity.includes("CRITICAL") || severity.includes("HIGH")
      ? 7
      : severity.includes("MEDIUM")
        ? 14
        : 30;

  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

function asArray(value: unknown) {
  return Array.isArray(value) ? value.filter(Boolean) : [];
}

function normalizePlan(plan: any, index: number) {
  if (typeof plan === "string") {
    return {
      title: plan,
      description: "Truvern generated this remediation follow-up from the assessment findings.",
      kind: "OTHER",
      dueAt: dueDateFor({}),
    };
  }

  const title =
    safeStr(plan?.title) ||
    safeStr(plan?.findingTitle) ||
    safeStr(plan?.control) ||
    safeStr(plan?.controlId) ||
    `Truvern remediation request ${index + 1}`;

  const evidence = [
    ...asArray(plan?.requiredEvidence),
    ...asArray(plan?.evidence),
    ...asArray(plan?.evidenceItems),
  ];

  const attestations = [
    ...asArray(plan?.requiredAttestation),
    ...asArray(plan?.requiredAttestations),
    ...asArray(plan?.attestations),
  ];

  const description = [
    safeStr(plan?.description),
    safeStr(plan?.releaseImpact) ? `Release impact: ${safeStr(plan.releaseImpact)}` : "",
    evidence.length ? `Required evidence:\n${evidence.map((x) => `- ${safeStr(x)}`).join("\n")}` : "",
    attestations.length ? `Required attestations:\n${attestations.map((x) => `- ${safeStr(x)}`).join("\n")}` : "",
    safeStr(plan?.evidenceSignal) ? `Evidence signal: ${safeStr(plan.evidenceSignal)}` : "",
  ].filter(Boolean).join("\n\n");

  return {
    title,
    sourceKey: safeStr(plan?.sourceKey) || packageSourceKey(title),
    questionPrompt: safeStr(plan?.questionPrompt),
    description: description || "Truvern generated this remediation request from vendor assessment findings.",
    kind: normalizeKind(`${title} ${plan?.kind ?? ""} ${plan?.control ?? ""} ${plan?.controlFamily ?? ""}`),
    severity: safeStr(plan?.severity ?? plan?.riskLevel ?? plan?.risk) || null,
    dueAt: dueDateFor(plan),
    requiredEvidence: evidence.map(safeStr).filter(Boolean),
    requiredAttestation: attestations.map(safeStr).filter(Boolean),
    recommendation: safeStr(plan?.recommendation),
    releaseImpact: safeStr(plan?.releaseImpact) || "Release blocked pending remediation or attestation review.",
    evidenceSignal: safeStr(plan?.evidenceSignal),
    raw: plan,
  };
}

function splitListText(value: string) {
  return value
    .split(/[,;\n]+/)
    .map((item) => safeStr(item).replace(/^[-•]\s*/, ""))
    .filter(Boolean);
}

function remediationQuestionPrompt(plan: any): string | null {
  const metadata =
    plan?.metadata && typeof plan.metadata === "object"
      ? plan.metadata
      : null;

  const direct = safeStr(
    plan?.questionPrompt ??
      metadata?.questionPrompt,
  );

  if (direct) {
    return direct;
  }

  const description = safeStr(plan?.description);
  const prefix = "Assessment question:";

  if (description.startsWith(prefix)) {
    const remainder = description.slice(prefix.length).trim();
    const scoreMarker = " This control scored ";
    const markerIndex = remainder.indexOf(scoreMarker);

    if (markerIndex >= 0) {
      return remainder.slice(0, markerIndex).trim() || null;
    }

    return remainder || null;
  }

  return null;
}

function vendorEvidenceInstruction(plan: any): string {
  const questionPrompt = remediationQuestionPrompt(plan);

  const requirementContext = questionPrompt
    ? ` The assessment item requiring remediation is: "${questionPrompt}"`
    : "";

  return [
    "Please provide evidence demonstrating that this control gap has been remediated.",
    "Upload supporting documentation or other evidence showing the corrective action implemented and its current operating status.",
    requirementContext,
  ]
    .filter(Boolean)
    .join(" ");
}
function mergePlanDetails(target: any, source: any) {
  const evidence = [
    ...asArray(target.requiredEvidence),
    ...asArray(source?.requiredEvidence),
    ...asArray(source?.evidence),
    ...asArray(source?.evidenceItems),
  ];

  const attestations = [
    ...asArray(target.requiredAttestation),
    ...asArray(source?.requiredAttestation),
    ...asArray(source?.requiredAttestations),
    ...asArray(source?.attestations),
  ];

  return {
    ...target,
    ...source,
    title: safeStr(target?.title) || safeStr(source?.title),
    requiredEvidence: Array.from(new Set(evidence.map(safeStr).filter(Boolean))),
    requiredAttestation: Array.from(new Set(attestations.map(safeStr).filter(Boolean))),
    recommendation: safeStr(target?.recommendation) || safeStr(source?.recommendation),
    releaseImpact: safeStr(target?.releaseImpact) || safeStr(source?.releaseImpact),
    evidenceSignal: safeStr(target?.evidenceSignal) || safeStr(source?.evidenceSignal),
  };
}

function extractPlans(responses: any) {
  const primaryPools = [
    responses?.truvernRemediation?.plans,
    responses?.structuredAssessment?.truvernRemediation?.plans,
    responses?.generatedDraft?.structuredAssessment?.truvernRemediation?.plans,
    responses?.remediationPlans,
  ];

  const primary = primaryPools.flatMap(asArray);


    // Existing drafts may predate generated remediation-plan persistence.
  // When no explicit plans exist, project the already-persisted canonical
  // findings into remediation plans without rerunning findings intelligence.
  const canonicalFindingPools = [
    responses?.canonicalGovernanceArtifact?.findings,
    responses?.canonicalFindings,
    responses?.generatedDraft?.canonicalGovernanceArtifact?.findings,
    responses?.generatedDraft?.canonicalFindings,
    responses?.truvernReviewerIntelligence?.findings,
  ];

  const canonicalFindings =
    canonicalFindingPools
      .map((pool) => asArray(pool))
      .find((pool) => pool.length > 0) || [];

  if (canonicalFindings.length > 0) {
    const seen = new Set<string>();

    return canonicalFindings
      .filter((finding: any) => {
        if (!finding || typeof finding !== "object") return false;

        if (finding.remediationRequired === false) return false;

        const severity =
          safeStr(finding.severity).toUpperCase();

        return [
          "CRITICAL",
          "HIGH",
          "MODERATE",
          "MEDIUM",
        ].includes(severity);
      })
      .map((finding: any, index: number) => {
        const title =
          safeStr(finding.title) ||
          safeStr(finding.controlTitle) ||
          safeStr(finding.control) ||
          safeStr(finding.controlId) ||
          `Governance finding ${index + 1}`;

        const description =
          safeStr(finding.description) ||
          safeStr(finding.summary) ||
          safeStr(finding.finding) ||
          safeStr(finding.rationale) ||
          `Remediation is required for ${title}.`;

        const requiredEvidence = [
          ...asArray(finding.requiredEvidence),
          ...asArray(finding.evidenceRequired),
          ...asArray(finding.evidence),
          ...asArray(finding.evidenceItems),
        ]
          .map(safeStr)
          .filter(Boolean);

        const requiredAttestation = [
          ...asArray(finding.requiredAttestation),
          ...asArray(finding.requiredAttestations),
          ...asArray(finding.attestationRequired),
          ...asArray(finding.attestations),
        ]
          .map(safeStr)
          .filter(Boolean);

        const recommendation =
          safeStr(finding.recommendation) ||
          safeStr(finding.remediation) ||
          safeStr(finding.remediationRecommendation) ||
          safeStr(finding.recommendedAction) ||
          "";

        return normalizePlan(
          {
            ...finding,
            title,
            description,
            requiredEvidence,
            requiredAttestation,
            recommendation,
            releaseImpact:
              safeStr(finding.releaseImpact) ||
              "Remediation must be reviewed before governance release.",
            evidenceSignal:
              safeStr(finding.evidenceSignal) ||
              "Evidence is required to validate remediation.",
            severity:
              safeStr(finding.severity).toUpperCase(),
            sourceKey:
              safeStr(finding.sourceKey) ||
              safeStr(finding.id) ||
              safeStr(finding.controlId) ||
              `canonical-finding-${index + 1}`,
          },
          index,
        );
      })
      .filter((plan) => {
        const key =
          `${safeStr(plan.sourceKey)}|${plan.title.toLowerCase()}`;

        if (!plan.title || seen.has(key)) return false;

        seen.add(key);
        return true;
      });
  }

  // R82G: canonical remediation-required findings are the
  // completeness authority. Generated remediation plans remain
  // available only when canonical findings are absent.

  if (primary.length > 0) {
    const seen = new Set<string>();

    return primary
      .map((plan, index) => normalizePlan(plan, index))
      .filter((plan) => {
        const key = safeStr(plan.sourceKey) || plan.title.toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

const fallback = [
    ...asArray(responses?.conditionsAndFollowUps),
    ...asArray(responses?.structuredAssessment?.conditionsAndFollowUps),
  ];

  const grouped: any[] = [];
  let current: any = null;

  for (const item of fallback) {
    const rawTitle =
      typeof item === "string"
        ? item
        : safeStr(item?.title ?? item?.findingTitle ?? item?.control ?? item?.controlId);

    const text = safeStr(rawTitle);
    const lower = text.toLowerCase();

    const isParentFinding =
      lower.includes("governance gap") ||
      lower.startsWith("vendor must resolve:") ||
      lower.startsWith("resolve:");

    const isEvidenceLine = lower.startsWith("required evidence:");
    const isAttestationLine =
      lower.startsWith("required attestation:") ||
      lower.startsWith("required attestations:");

    if (isParentFinding) {
      const cleanTitle = text
        .replace(/^vendor must resolve:\s*/i, "")
        .replace(/^resolve:\s*/i, "")
        .trim();

      current = typeof item === "object" && item
        ? { ...item, title: cleanTitle || text }
        : { title: cleanTitle || text };

      grouped.push(current);
      continue;
    }

    if ((isEvidenceLine || isAttestationLine) && current) {
      const cleaned = text
        .replace(/^required evidence:\s*/i, "")
        .replace(/^required attestations?:\s*/i, "")
        .trim();

      if (isEvidenceLine) {
        current.requiredEvidence = [
          ...asArray(current.requiredEvidence),
          ...splitListText(cleaned),
        ];
      }

      if (isAttestationLine) {
        current.requiredAttestation = [
          ...asArray(current.requiredAttestation),
          ...splitListText(cleaned),
        ];
      }

      continue;
    }

    if (current && lower.includes("reviewer validation")) {
      current.requiredAttestation = [
        ...asArray(current.requiredAttestation),
        "Reviewer validation before governance release",
      ];
      continue;
    }

    // Keep generic operational follow-ups out of vendor remediation packages.
    if (
      lower.startsWith("continue ") ||
      lower.startsWith("maintain ") ||
      lower.startsWith("notify customers")
    ) {
      continue;
    }

    if (typeof item === "object" && item) {
      current = mergePlanDetails(current || {}, item);
      if (!grouped.includes(current)) grouped.push(current);
    }
  }

  const seen = new Set<string>();
  return grouped
    .map((plan, index) => normalizePlan(plan, index))
    .filter((plan) => {
      const key = safeStr(plan.sourceKey) || plan.title.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export async function POST(_req: Request, props: Props) {
  try {
    const actor = await requireReviewerAccess();
    requireGovernanceCapability(
      actor,
      "assessment.review",
    );

    const { userId } = await auth();
    const resolved = await props.params;
    const assignmentId = Number(resolved?.id);

    if (!Number.isFinite(assignmentId) || assignmentId <= 0) {
      return NextResponse.json({ ok: false, error: "Assignment id required." }, { status: 400 });
    }
    await requireReviewAssignmentAccess(
      assignmentId,
    );

    const assignment =
      await findReviewAssignment({
        where: {
          id: assignmentId,
        },
        select: {
          id: true,
          vendorId: true,
          organizationId: true,
        },
      });

    if (
      assignment &&
      actor.role !== "OPS" &&
      actor.organizationId != null &&
      actor.organizationId !== assignment.organizationId
    ) {
      return NextResponse.json(
        { ok: false, error: "Forbidden." },
        { status: 403 },
      );
    }
    const latestResponse =
      assignment
        ? await findLatestReviewResponse(assignment.id)
        : null;

    const row =
      assignment
        ? {
            assignmentId: assignment.id,
            vendorId: assignment.vendorId,
            organizationId: assignment.organizationId,
            responses: latestResponse?.responses ?? null,
          }
        : null;

    if (!row) {
      return NextResponse.json({ ok: false, error: "Review assignment not found." }, { status: 404 });
    }

    const responses = safeJson(row.responses);
    const rawPlans = extractPlans(responses);

    if (rawPlans.length === 0) {
      return NextResponse.json({
        ok: true,
        createdCount: 0,
        skippedCount: 0,
        message: "No generated remediation plans found.",
      });
    }

    // ----------------------------------------------------------
    // Deterministic logical-plan reconciliation.
    //
    // Different generated source keys must not allow duplicate
    // logical remediation work to pass silently. Same-title plans
    // are collapsed only when their remediation semantics match.
    // Otherwise publishing fails closed before any database write.
    // ----------------------------------------------------------

    function planSemanticSignature(plan: any) {
      return JSON.stringify({
        title: safeStr(plan.title).toLowerCase(),
        kind: safeStr(plan.kind).toUpperCase(),
        severity: safeStr(plan.severity).toUpperCase(),
        questionPrompt: safeStr(plan.questionPrompt),
        description: safeStr(plan.description),
        recommendation: safeStr(plan.recommendation),
        releaseImpact: safeStr(plan.releaseImpact),
        evidenceSignal: safeStr(plan.evidenceSignal),
        requiredEvidence: asArray(plan.requiredEvidence),
        requiredAttestation: asArray(plan.requiredAttestation),
      });
    }

    const planByLogicalTitle =
      new Map<string, any>();

    for (const plan of rawPlans) {
      const logicalTitle =
        safeStr(plan.title).toLowerCase();

      if (!logicalTitle) {
        continue;
      }

      const prior =
        planByLogicalTitle.get(logicalTitle);

      if (!prior) {
        planByLogicalTitle.set(
          logicalTitle,
          plan,
        );
        continue;
      }

      if (
        planSemanticSignature(prior) !==
        planSemanticSignature(plan)
      ) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "Remediation reconciliation conflict.",
            reason:
              "Multiple generated remediation plans share a logical title but differ semantically.",
            title: plan.title,
          },
          {
            status: 409,
          },
        );
      }
    }

    const plans =
      Array.from(
        planByLogicalTitle.values(),
      );

    // ----------------------------------------------------------
    // Read-only reconciliation preflight.
    //
    // Every plan is resolved before the first package or evidence
    // request mutation occurs.
    // ----------------------------------------------------------

    const reconciliation: Array<{
      plan: any;
      remediationPayload: Prisma.InputJsonValue;
      existingRequestId: number | null;
      existingPackage:
        | {
            id: number;
            sourceKey: string;
            title: string;
            severity: string | null;
            dueAt: Date | null;
            payload: any;
          }
        | null;
    }> = [];

    for (const plan of plans) {
      const existingRequests =
        await findEvidenceRequests({
          where: {
            vendorId:
              Number(row.vendorId),
            organizationId:
              Number(row.organizationId),
            status: {
              not: "CANCELLED",
            },
            OR: [
              {
                title: {
                  equals: plan.title,
                  mode: "insensitive",
                },
              },
              {
                AND: [
                  {
                    title: null,
                  },
                  {
                    label: {
                      equals: plan.title,
                      mode: "insensitive",
                    },
                  },
                ],
              },
            ],
          },
          select: {
            id: true,
          },
          orderBy: {
            id: "asc",
          },
          take: 2,
        });

      if (existingRequests.length > 1) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "Remediation reconciliation conflict.",
            reason:
              "Multiple active evidence requests match the same remediation title.",
            title: plan.title,
            evidenceRequestIds:
              existingRequests.map(
                (item) => item.id,
              ),
          },
          {
            status: 409,
          },
        );
      }

      const existingRequestId =
        existingRequests.length === 1
          ? Number(
              existingRequests[0].id,
            )
          : null;

      const linkedPackageRows =
        existingRequestId != null
          ? await findRemediationPackages({
              where: {
                reviewAssignmentId:
                  assignmentId,
                evidenceRequestId:
                  existingRequestId,
              },
              select: {
                id: true,
                sourceKey: true,
                title: true,
                severity: true,
                dueAt: true,
                payload: true,
              },
              orderBy: {
                id: "asc",
              },
            })
          : [];

      let existingPackage:
        | {
            id: number;
            sourceKey: string;
            title: string;
            severity: string | null;
            dueAt: Date | null;
            payload: any;
          }
        | null = null;

      if (linkedPackageRows.length === 1) {
        existingPackage =
          linkedPackageRows[0];
      } else if (
        linkedPackageRows.length > 1
      ) {
        const activeOverridePackages =
          linkedPackageRows.filter(
            (pkg) =>
              safeJson(pkg.payload)
                ?.reviewerOverride
                ?.active === true,
          );

        if (
          activeOverridePackages.length !== 1
        ) {
          return NextResponse.json(
            {
              ok: false,
              error:
                "Remediation reconciliation conflict.",
              reason:
                "Multiple remediation packages are linked to one evidence request and no unique reviewer override identifies the authoritative package.",
              title: plan.title,
              evidenceRequestId:
                existingRequestId,
              packageIds:
                linkedPackageRows.map(
                  (pkg) => pkg.id,
                ),
              activeOverridePackageIds:
                activeOverridePackages.map(
                  (pkg) => pkg.id,
                ),
            },
            {
              status: 409,
            },
          );
        }

        existingPackage =
          activeOverridePackages[0];
      }

      if (!existingPackage) {
        const sourceKeyPackageRows =
          await findRemediationPackages({
            where: {
              reviewAssignmentId:
                assignmentId,
              sourceKey:
                plan.sourceKey!,
            },
            select: {
              id: true,
              sourceKey: true,
              title: true,
              severity: true,
              dueAt: true,
              payload: true,
            },
            orderBy: {
              id: "asc",
            },
            take: 2,
          });

        if (
          sourceKeyPackageRows.length > 1
        ) {
          return NextResponse.json(
            {
              ok: false,
              error:
                "Remediation reconciliation conflict.",
              reason:
                "Multiple remediation packages match the same assignment/sourceKey identity.",
              title: plan.title,
              sourceKey:
                plan.sourceKey,
              packageIds:
                sourceKeyPackageRows.map(
                  (pkg) => pkg.id,
                ),
            },
            {
              status: 409,
            },
          );
        }

        existingPackage =
          sourceKeyPackageRows[0] ??
          null;
      }

      const remediationPayload =
        JSON.parse(
          JSON.stringify({
            sourceKey:
              plan.sourceKey,
            questionPrompt:
              plan.questionPrompt,
            title:
              plan.title,
            summary:
              plan.description,
            requiredEvidence:
              plan.requiredEvidence,
            requiredAttestations:
              plan.requiredAttestation,
            recommendation:
              plan.recommendation,
            releaseImpact:
              plan.releaseImpact,
            evidenceSignal:
              plan.evidenceSignal,
            severity:
              plan.severity,
          }),
        ) as Prisma.InputJsonValue;

      reconciliation.push({
        plan,
        remediationPayload,
        existingRequestId,
        existingPackage,
      });
    }

    // ----------------------------------------------------------
    // Mutation phase.
    //
    // No execution reaches this point unless every plan completed
    // deterministic preflight successfully.
    // ----------------------------------------------------------

    const created: number[] = [];
    const skipped: string[] = [];

    for (
      const decision of reconciliation
    ) {
      const {
        plan,
        remediationPayload,
        existingRequestId,
        existingPackage,
      } = decision;

      const existingPackagePayload =
        safeJson(
          existingPackage?.payload,
        );

      const reviewerOverrideActive =
        existingPackagePayload
          ?.reviewerOverride
          ?.active === true;

      const preservedReviewerPayload =
        reviewerOverrideActive
          ? (
              JSON.parse(
                JSON.stringify({
                  ...existingPackagePayload,
                  latestGeneratedBaseline:
                    remediationPayload,
                  latestGeneratedAt:
                    new Date()
                      .toISOString(),
                }),
              ) as Prisma.InputJsonValue
            )
          : null;

      const remediationPackage =
        existingPackage
          ? await updateRemediationPackage({
              where: {
                id:
                  existingPackage.id,
              },
              data:
                reviewerOverrideActive &&
                preservedReviewerPayload
                  ? {
                      title:
                        existingPackage.title,
                      severity:
                        existingPackage.severity,
                      dueAt:
                        existingPackage.dueAt,
                      payload:
                        preservedReviewerPayload,
                    }
                  : {
                      title:
                        plan.title,
                      severity:
                        plan.severity,
                      dueAt:
                        plan.dueAt,
                      payload:
                        remediationPayload,
                    },
              select: {
                id: true,
              },
            })
          : await upsertRemediationPackage({
              where: {
                reviewAssignmentId_sourceKey:
                  {
                    reviewAssignmentId:
                      assignmentId,
                    sourceKey:
                      plan.sourceKey!,
                  },
              },
              create: {
                reviewAssignmentId:
                  assignmentId,
                vendorId:
                  Number(row.vendorId),
                organizationId:
                  Number(
                    row.organizationId,
                  ),
                sourceKey:
                  plan.sourceKey!,
                title:
                  plan.title,
                status:
                  "REQUESTED",
                severity:
                  plan.severity,
                dueAt:
                  plan.dueAt,
                payload:
                  remediationPayload,
              },
              update: {
                title:
                  plan.title,
                severity:
                  plan.severity,
                dueAt:
                  plan.dueAt,
                payload:
                  remediationPayload,
              },
              select: {
                id: true,
              },
            });

      if (
        existingRequestId != null
      ) {
        const packageId =
          remediationPackage.id;

        if (
          !Number.isFinite(packageId)
        ) {
          throw new Error(
            "Remediation package id missing while linking existing evidence request.",
          );
        }

        await updateRemediationPackage({
          where: {
            id: packageId,
          },
          data: {
            evidenceRequestId:
              existingRequestId,
          },
        });

        skipped.push(
          plan.title,
        );

        continue;
      }

      const insertedEvidenceRequest =
        await createEvidenceRequest({
          data: {
            vendorId:
              Number(row.vendorId),
            organizationId:
              Number(
                row.organizationId,
              ),
            requestedBy:
              userId ||
              "truvern-findings-engine",
            kind:
              plan.kind as EvidenceRequestKind,
            label:
              plan.title.slice(
                0,
                240,
              ),
            title:
              plan.title,
            description:
              vendorEvidenceInstruction(
                plan,
              ),
            dueAt:
              plan.dueAt,
            status:
              "REQUESTED",
            requestedAt:
              new Date(),
            notes:
              "Auto-created by Truvern Findings Engine.",
          },
          select: {
            id: true,
          },
        });

      const evidenceRequestId =
        insertedEvidenceRequest.id;

      created.push(
        evidenceRequestId,
      );

      const packageId =
        remediationPackage.id;

      if (
        !Number.isFinite(packageId)
      ) {
        throw new Error(
          "Remediation package id missing while linking created evidence request.",
        );
      }

      await updateRemediationPackage({
        where: {
          id: packageId,
        },
        data: {
          evidenceRequestId,
        },
      });
    }

    return NextResponse.json({
      ok: true,
      createdCount:
        created.length,
      createdIds:
        created,
      skippedCount:
        skipped.length,
      skipped,
      message:
        `Published ${created.length} generated remediation request(s).`,
    });
  } catch (error: any) {
    const authError =
      governanceAuthErrorResponse(error);

    if (authError) {
      return authError;
    }
    console.error("Auto-publish remediation failed:", error);
    return NextResponse.json(
      { ok: false, error: safeStr(error?.message) || "Failed to publish remediation requests." },
      { status: 500 },
    );
  }
}
