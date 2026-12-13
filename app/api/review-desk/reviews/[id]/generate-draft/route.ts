import { deriveCanonicalGovernanceOutcome } from "@/lib/governance/intelligence/governance-intelligence-engine";
import type { Prisma } from "@prisma/client";
import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireDbOrganization } from "@/lib/org-db";
import { resolveOrganizationPlanTier } from "@/lib/billing/organization-plan";
import { isTruvernOperator } from "@/lib/truvern-ops-access";
import { requireReviewAssignmentAccess } from "@/lib/auth/truvern-governance";
import { createReviewResponse, findLatestReviewResponse, updateReviewResponse } from "@/lib/repositories/review-response-repository";
import {
  findReviewAssignment,
  updateReviewAssignment,
} from "@/lib/repositories/review-assignment-repository";
import { findVendor } from "@/lib/repositories/vendor-repository";
import { findReviewRequest } from "@/lib/repositories/review-request-repository";
import { findFirstAssessmentRun } from "@/lib/repositories/assessment-run-repository";
import { findFirstAssessment } from "@/lib/repositories/assessment-repository";
import { findAssessmentAnswers } from "@/lib/repositories/assessment-answer-repository";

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

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function inferRiskLevel(vendor: any, assessmentRun: any) {
  const score = Number(vendor?.riskScore ?? assessmentRun?.score ?? 0);
  const criticality = upper(vendor?.criticality);

  // Canonical posture semantics: higher assessment score is better.
  // Criticality may elevate governance risk independently of posture.
  if (criticality === "CRITICAL" || (score > 0 && score < 45)) return "HIGH";
  if (criticality === "HIGH" || (score > 0 && score < 75)) return "MEDIUM";
  if (score >= 75) return "LOW";

  return "MEDIUM";
}

function inferDecision(riskLevel: string) {
  if (riskLevel === "HIGH" || riskLevel === "CRITICAL") {
    return "APPROVE_WITH_CONDITIONS";
  }

  return "APPROVE";
}

function buildFindings(args: {
  vendor: any;
  assessmentRun: any;
  riskLevel: string;
  decision: string;
}) {
  const vendor = args.vendor;
  const assessmentRun = args.assessmentRun;

  const vendorName = safeStr(vendor?.name) || "Vendor";
  const category = safeStr(vendor?.category) || "General";
  const criticality = safeStr(vendor?.criticality) || "STANDARD";

  const assessmentStatus =
    safeStr(assessmentRun?.status) || "REVIEW";

  const riskScore =
    vendor?.riskScore != null
      ? String(vendor.riskScore)
      : "Not currently scored";

  const completedAt =
  assessmentRun?.completedAt ||
  assessmentRun?.submittedAt ||
  assessmentRun?.sealedAt ||
  assessmentRun?.finishedAt ||
  assessmentRun?.updatedAt ||
  null;

const formattedCompletedAt = completedAt
  ? new Date(completedAt).toLocaleString()
  : null;

  return [
    `EXECUTIVE SUMMARY`,
    ``,
    `${vendorName} completed a Truvern governance assessment review for operational, security, and vendor risk evaluation.`,
    ``,
    `Truvern performed an initial governance review using submitted assessment data, vendor profile context, operational metadata, and available evidence artifacts.`,
    ``,
    `Overall governance recommendation: ${args.decision}.`,
    ``,
    `Residual risk assessment: ${args.riskLevel}.`,
    ``,
    `VENDOR PROFILE`,
    ``,
    `Vendor name: ${vendorName}`,
    `Category: ${category}`,
    `Criticality: ${criticality}`,
    `Vendor risk score: ${riskScore}`,
    ``,
    `ASSESSMENT CONTEXT`,
    ``,
    `Assessment workflow status: ${assessmentStatus}`,
    formattedCompletedAt
  ? `Assessment completion timestamp: ${formattedCompletedAt}`
  : `Assessment completion timestamp: Pending`,
    ``,
    `INITIAL GOVERNANCE OBSERVATIONS`,
    ``,
      `- Vendor profile and submitted assessment indicate an operational posture consistent with the declared business category and criticality level.`,
    ``,
      `- No immediate critical blockers were identified during automated draft analysis.`,
    ``,
      `- Additional operator review, evidence validation, and governance verification may still be required prior to formal release.`,
    ``,
    `RECOMMENDED GOVERNANCE OUTCOME`,
    ``,
    `Decision recommendation: ${args.decision}`,
    `Residual risk classification: ${args.riskLevel}`,
    ``,
    `TRUVERN GOVERNANCE REVIEW`,
``,
`This assessment was reviewed through Truvern governance workflows using submitted assessment materials, vendor operational context, evidence documentation, and risk evaluation procedures.`,
``,
`Based on the available assessment information and governance review process, Truvern determined that the current recommendation and residual risk classification accurately reflect the vendor's present operational and risk posture.`,
``,
`This assessment outcome is prepared for governance release and customer consumption.`,
``
  ].join("\n");
}


// CREATE_BASELINE_REVIEW_RESPONSE_WHEN_MISSING
async function ensureReviewResponseForAssignment({
  reviewAssignmentId,
  organizationId,
  vendorId,
}: {
  reviewAssignmentId: number;
  organizationId: number | null;
  vendorId: number | null;
}) {
  const existing = await findLatestReviewResponse(reviewAssignmentId);

  if (existing) {
    return existing;
  }

  const nowIso = new Date().toISOString();

  const initialResponses = {
    intent: "reviewer_intelligence",
    releaseState: "DRAFT",
    assessmentGeneratedAt: nowIso,
    reviewFinalizedAt: nowIso,
    truvernReviewerIntelligence: {
      riskLevel: "Not recorded",
      decision: "Not recorded",
      findings: [],
      executiveSummary: "Not recorded.",
      finalAssessment: "Not recorded.",
    },
  };

  type BaselineReviewResponseRow = {
    id: number;
    responses: Prisma.JsonValue;
  };

  const created = await prisma.$queryRaw<BaselineReviewResponseRow[]>`
    insert into "ReviewResponse" (
      "reviewAssignmentId",
      "organizationId",
      "vendorId",
      responses,
      "createdAt",
      "updatedAt"
    )
    values (
      ${reviewAssignmentId},
      ${organizationId},
      ${vendorId},
      ${JSON.stringify(initialResponses)}::jsonb,
      now(),
      now()
    )
    returning id, responses
  `;

  return created[0];
}
function answerTextValue(answer: any): string {
  if (answer?.valueJson === false) return "false";
  if (answer?.valueJson === true) return "true";

  const raw =
    answer?.value ??
    answer?.valueJson ??
    answer?.answer ??
    answer?.response ??
    answer?.text ??
    "";

  if (typeof raw === "string") return raw;
  if (raw == null) return "";

  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function questionTextValue(answer: any): string {
  return safeStr(
    answer?.question?.text ||
      answer?.question?.description ||
      answer?.questionText ||
      answer?.prompt ||
      `Question #${answer?.questionId ?? "unknown"}`,
  );
}

function answerIndicatesGap(value: string): boolean {
  const normalized = value.toLowerCase();

  if (!normalized.trim()) return true;

  return (
    normalized.includes("false") ||
    normalized.includes("no") ||
    normalized.includes("not ") ||
    normalized.includes("missing") ||
    normalized.includes("incomplete") ||
    normalized.includes("none") ||
    normalized.includes("unknown") ||
    normalized.includes("partial") ||
    normalized.includes("pending") ||
    normalized.includes("manual") ||
    normalized.includes("not implemented") ||
    normalized.includes("not available") ||
    normalized.includes("not provided")
  );
}

function classifyFrameworkFinding(question: string, value: string) {
  const text = `${question} ${value}`.toLowerCase();

  if (text.includes("mfa") || text.includes("multi-factor") || text.includes("access") || text.includes("account") || text.includes("privileged")) {
    return {
      id: "ac-ia-access-control",
      control: "AC-2 / IA-2",
      title: "Access Control and MFA Governance Validation Required",
      severity: "HIGH",
      controlFamily: "Access Control / Identification and Authentication",
      controlName: "Account Management and Multi-Factor Authentication",
      recommendation:
        "Provide access review reports, privileged access procedures, MFA enforcement evidence, and account lifecycle documentation.",
      requiredEvidence: [
        "User access review report",
        "Privileged access control procedure",
        "MFA enforcement evidence",
        "Account lifecycle documentation",
      ],
      requiredAttestation: [
        "Formal access control owner attestation",
        "Security owner confirmation",
      ],
    };
  }

  if (text.includes("incident") || text.includes("ir-") || text.includes("breach") || text.includes("tabletop") || text.includes("response plan")) {
    return {
      id: "ir-incident-response",
      control: "IR-4 / IR-8",
      title: "Incident Response Evidence Gap",
      severity: "MEDIUM",
      controlFamily: "Incident Response",
      controlName: "Incident Handling and Incident Response Plan",
      recommendation:
        "Provide incident response plan, tabletop exercise evidence, escalation procedures, and incident response testing records.",
      requiredEvidence: [
        "Incident response plan",
        "Tabletop exercise evidence",
        "Escalation procedure",
        "Incident response testing record",
      ],
      requiredAttestation: ["Incident response owner attestation"],
    };
  }

  if (text.includes("log") || text.includes("audit") || text.includes("monitor") || text.includes("alert") || text.includes("siem")) {
    return {
      id: "au-audit-monitoring",
      control: "AU-6 / AU-12",
      title: "Audit Logging and Monitoring Validation Required",
      severity: "MEDIUM",
      controlFamily: "Audit and Accountability",
      controlName: "Audit Review, Analysis, Reporting, and Record Generation",
      recommendation:
        "Provide logging standards, SIEM or monitoring evidence, alert review procedures, and retention policy documentation.",
      requiredEvidence: [
        "Logging standard",
        "SIEM or monitoring evidence",
        "Alert review procedure",
        "Log retention policy",
      ],
      requiredAttestation: ["Audit logging control owner attestation"],
    };
  }

  if (text.includes("policy") || text.includes("policies") || text.includes("reviewed at least annually") || text.includes("annual")) {
    return {
      id: "pl-policy-review-governance",
      control: "PL-2 / PM-9",
      title: "Security Policy Review Governance Gap",
      severity: "MEDIUM",
      controlFamily: "Planning / Program Management",
      controlName: "System Security Plan and Risk Management Strategy",
      recommendation:
        "Provide current security policies, annual review evidence, approval records, and policy owner attestation.",
      requiredEvidence: [
        "Current security policy set",
        "Annual policy review record",
        "Policy approval evidence",
        "Policy owner attestation",
      ],
      requiredAttestation: ["Security policy owner attestation"],
    };
  }

  if (text.includes("endpoint") || text.includes("managed security tooling") || text.includes("protected with managed")) {
    return {
      id: "si-endpoint-protection",
      control: "SI-3 / SI-4",
      title: "Endpoint Protection and Monitoring Gap",
      severity: "HIGH",
      controlFamily: "System and Information Integrity",
      controlName: "Malicious Code Protection and System Monitoring",
      recommendation:
        "Provide endpoint protection deployment evidence, managed security tooling coverage, alerting evidence, and exception tracking.",
      requiredEvidence: [
        "Endpoint protection deployment evidence",
        "Managed security tooling coverage report",
        "Alerting and monitoring evidence",
        "Endpoint exception tracking",
      ],
      requiredAttestation: ["Endpoint security owner attestation"],
    };
  }

  if (text.includes("availability") || text.includes("critical systems monitored")) {
    return {
      id: "ca-availability-monitoring",
      control: "CA-7 / AU-6",
      title: "Critical System Availability Monitoring Gap",
      severity: "MEDIUM",
      controlFamily: "Security Assessment / Audit and Accountability",
      controlName: "Continuous Monitoring and Audit Review",
      recommendation:
        "Provide availability monitoring evidence, uptime alerting procedures, escalation workflow, and monitoring ownership attestation.",
      requiredEvidence: [
        "Availability monitoring evidence",
        "Uptime alerting procedure",
        "Escalation workflow",
        "Monitoring owner attestation",
      ],
      requiredAttestation: ["Monitoring owner attestation"],
    };
  }

  if (text.includes("backup") || text.includes("recovery") || text.includes("restore") || text.includes("continuity") || text.includes("disaster")) {
    return {
      id: "cp-backup-recovery",
      control: "CP-9 / CP-10",
      title: "Backup and Recovery Validation Required",
      severity: "MEDIUM",
      controlFamily: "Contingency Planning",
      controlName: "System Backup and Recovery",
      recommendation:
        "Provide backup policy, restore test evidence, recovery procedure, and business continuity documentation.",
      requiredEvidence: [
        "Backup policy",
        "Restore test evidence",
        "Recovery procedure",
        "Business continuity plan",
      ],
      requiredAttestation: ["Continuity or infrastructure owner attestation"],
    };
  }

  if (text.includes("vulnerab") || text.includes("patch") || text.includes("remediation") || text.includes("flaw") || text.includes("scan")) {
    return {
      id: "ra-si-vulnerability-management",
      control: "RA-5 / SI-2",
      title: "Vulnerability and Patch Management Evidence Gap",
      severity: "HIGH",
      controlFamily: "Risk Assessment / System and Information Integrity",
      controlName: "Vulnerability Monitoring and Flaw Remediation",
      recommendation:
        "Provide vulnerability scan results, patch reports, remediation SLA evidence, and exception tracking records.",
      requiredEvidence: [
        "Vulnerability scan report",
        "Patch management report",
        "Remediation SLA evidence",
        "Exception tracking record",
      ],
      requiredAttestation: ["Vulnerability management owner attestation"],
    };
  }

  if (text.includes("change") || text.includes("configuration") || text.includes("baseline") || text.includes("approval")) {
    return {
      id: "cm-change-configuration",
      control: "CM-2 / CM-3",
      title: "Configuration and Change Management Evidence Gap",
      severity: "MEDIUM",
      controlFamily: "Configuration Management",
      controlName: "Baseline Configuration and Configuration Change Control",
      recommendation:
        "Provide configuration baseline evidence, change approval records, and change management workflow documentation.",
      requiredEvidence: [
        "Configuration baseline evidence",
        "Change approval record",
        "Change management procedure",
        "Implementation review evidence",
      ],
      requiredAttestation: ["Configuration management owner attestation"],
    };
  }

  if (text.includes("training") || text.includes("awareness") || text.includes("employee")) {
    return {
      id: "at-security-awareness",
      control: "AT-2",
      title: "Security Awareness Training Validation Required",
      severity: "LOW",
      controlFamily: "Awareness and Training",
      controlName: "Literacy Training and Awareness",
      recommendation:
        "Provide security awareness training records, completion reports, and annual training policy.",
      requiredEvidence: [
        "Security awareness training policy",
        "Training completion report",
        "Employee training evidence",
      ],
      requiredAttestation: ["Training program owner attestation"],
    };
  }

  if (text.includes("vendor") || text.includes("supplier") || text.includes("third party") || text.includes("supply chain")) {
    return {
      id: "sr-vendor-governance",
      control: "SR-6 / RA-3",
      title: "Vendor and Supply Chain Risk Validation Required",
      severity: "MEDIUM",
      controlFamily: "Supply Chain Risk Management / Risk Assessment",
      controlName: "Supplier Reviews and Risk Assessment",
      recommendation:
        "Provide vendor risk review evidence, supplier monitoring records, and risk assessment methodology.",
      requiredEvidence: [
        "Vendor risk review evidence",
        "Supplier monitoring record",
        "Risk assessment methodology",
        "Risk register extract",
      ],
      requiredAttestation: ["Vendor governance owner attestation"],
    };
  }

  return {
    id: "ca-control-validation",
    control: "CA-2 / CA-7",
    title: "Control Assessment Validation Required",
    severity: "MEDIUM",
    controlFamily: "Security Assessment and Authorization",
    controlName: "Control Assessment and Continuous Monitoring",
    recommendation:
      "Provide control assessment evidence, monitoring records, remediation evidence, or owner attestation.",
    requiredEvidence: [
      "Control assessment evidence",
      "Continuous monitoring record",
      "Remediation evidence",
      "Control owner attestation",
    ],
    requiredAttestation: ["Control owner attestation"],
  };
}

function buildResponseDrivenFindingsV2(submittedAssessment: any, fallbackText: string) {
  const answers = Array.isArray(submittedAssessment?.answers)
    ? submittedAssessment.answers
    : [];

  const findingMap = new Map<string, any>();

  for (const answer of answers) {
    const question = questionTextValue(answer);
    const value = answerTextValue(answer);

    if (!answerIndicatesGap(value)) continue;

    const finding = classifyFrameworkFinding(question, value);
    const existing = findingMap.get(finding.id);

    const evidenceTrail = {
      question,
      response: value || "No answer provided",
      questionId: answer?.questionId ?? null,
    };

    if (existing) {
      existing.evidenceTrail.push(evidenceTrail);
      if (existing.severity !== "HIGH" && finding.severity === "HIGH") {
        existing.severity = "HIGH";
      }
    } else {
      findingMap.set(finding.id, {
        ...finding,
        evidenceTrail: [evidenceTrail],
        attestationRequired: finding.severity === "HIGH",
        remediationRequired: true,
        dueAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      });
    }
  }

  const findings = Array.from(findingMap.values()).slice(0, 12);

  if (findings.length === 0) {
    return {
      findingsText: fallbackText,
      responseDrivenFindings: [],
      intelligenceMode: "fallback",
    };
  }

  const findingsText = findings
    .map((finding) => {
      const sample = finding.evidenceTrail?.[0];

      return [
        `- [${finding.severity}] ${finding.control} ${finding.title}: ${finding.controlFamily}. ${finding.controlName}.`,
        `  Evidence signal: ${sample?.question ?? "Questionnaire response"} -> ${sample?.response ?? "Not provided"}`,
        `  Recommendation: ${finding.recommendation}`,
      ].join("\n");
    })
    .join("\n");

  return {
    findingsText,
    responseDrivenFindings: findings,
    intelligenceMode: "response-driven-v2",
  };
}
export async function POST(_req: Request, ctx: RouteContext) {
  const gate = await requireApiAuth();

  if (!gate.ok) {
    return gate.response;
  }

try {
    const params = await ctx.params;
    const assignmentId = safeInt(params?.id);

    if (!assignmentId) {
      return json(400, {
        ok: false,
        error: "Invalid assignment id.",
      });
    }
    await requireReviewAssignmentAccess(assignmentId);

    const assignment =
      await findReviewAssignment({
        where: {
          id: assignmentId,
        },
      });

    if (!assignment) {
      return json(404, {
        ok: false,
        error: "Review assignment not found.",
      });
    }

    const canManageTruvernReview =
      await isTruvernOperator();

    const orgTier = gate.org && "id" in gate.org
  ? await resolveOrganizationPlanTier(Number((gate.org as any).id))
  : "FREE";

    const canUseFindingsEngine =
      canManageTruvernReview ||
      orgTier === "PRO" ||
      orgTier === "ENTERPRISE";

    if (!canUseFindingsEngine) {
      return json(403, {
        ok: false,
        code: "UPGRADE_REQUIRED",
        error:
          "Automated findings generation is available on Truvern Pro and Enterprise plans.",
      });
    }
    const assignmentType = upper(
  assignment.assignmentType || assignment.note,
);

const isTruvernReview = assignmentType.includes("TRUVERN");
const isInternalReview = assignmentType.includes("INTERNAL");

if (!isTruvernReview && !isInternalReview) {
  return json(409, {
    ok: false,
    error:
      "Draft generation is available for Truvern expert reviews and Pro internal governance reviews.",
  });
}

    const reviewRequestId = safeInt(
  assignment.reviewRequestId,
);

if (!reviewRequestId) {
  return json(409, {
    ok: false,
    error: "Review assignment is missing a review request.",
  });
}
    const request =
      await findReviewRequest({
        where: {
          id: reviewRequestId,
        },
      });

if (!request) {
  return json(404, {
    ok: false,
    error: "Review request not found.",
  });
}

const vendorId = safeInt(request.vendorId);

const linkedAssessmentId = safeInt(request.assessmentId);
if (!vendorId) {
  return json(409, {
    ok: false,
    error: "Review request is missing a vendor.",
  });
}
    const vendor =
      await findVendor({
        where: {
          id: vendorId,
        },
        select: {
          id: true,
          name: true,
          category: true,
          tier: true,
          criticality: true,
          riskScore: true,
          status: true,
          organizationId: true,
        },
      });

    if (!vendor) {
      return json(404, {
        ok: false,
        error: "Vendor not found.",
      });
    }
    const assessmentRun =
      await findFirstAssessmentRun({
        where: {
          vendorId,
        },
        orderBy: [
          {
            completedAt: {
              sort: "desc",
              nulls: "last",
            },
          },
          {
            updatedAt: "desc",
          },
          {
            id: "desc",
          },
        ],
      });
    const submittedAssessment = await findFirstAssessment({
      where: linkedAssessmentId
        ? {
            id: linkedAssessmentId,
            vendorId,
            organizationId: vendor.organizationId,
          }
        : {
            vendorId,
            status: {
              in: ["SUBMITTED", "REVIEW_READY"],
            },
          },
      orderBy: linkedAssessmentId
        ? undefined
        : {
            submittedAt: "desc",
          },
      include: {
        answers: {
          include: {
            question: true,
          },
          orderBy: {
            updatedAt: "desc",
          },
        },
        template: true,
      },
    });

    const assessmentAnswerRowsForFindings =
      await findAssessmentAnswers({
        where: linkedAssessmentId
          ? {
              assessmentId: linkedAssessmentId,
              assessment: {
                is: {
                  vendorId: vendor.id,
                  organizationId: vendor.organizationId,
                },
              },
            }
          : {
              assessment: {
                is: {
                  vendorId: vendor.id,
                  organizationId: vendor.organizationId,
                  status: {
                    in: ["SUBMITTED", "REVIEW_READY"],
                  },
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
              text: true,
              description: true,
              category: true,
            },
          },
        },
        orderBy: [
          {
            assessment: {
              submittedAt: {
                sort: "desc",
                nulls: "last",
              },
            },
          },
          {
            assessment: {
              id: "desc",
            },
          },
          {
            id: "asc",
          },
        ],
        take: 250,
      });

    const submittedAnswerCount =
      assessmentAnswerRowsForFindings.length ||
      submittedAssessment?.answers?.length ||
      0;

    const submittedAnswerSummary =
      submittedAssessment?.answers
        ?.map((answer) => {
          const prompt =
            answer.question?.text ||
            answer.question?.description ||
            `Question #${answer.questionId}`;

          const value =
            typeof answer.value === "string"
              ? answer.value
              : answer.value == null
                ? "No answer provided"
                : JSON.stringify(answer.value);

          return `- ${prompt}: ${value}`;
        })
        .join("\n") || "No submitted questionnaire answers were found.";
    const existing = await findLatestReviewResponse(assignmentId);

    const existingResponses =
      existing?.responses &&
      typeof existing.responses === "object" &&
      !Array.isArray(existing.responses)
        ? (existing.responses as Record<string, unknown>)
        : {};

    const existingIntelligence =
      existingResponses.truvernReviewerIntelligence &&
      typeof existingResponses.truvernReviewerIntelligence === "object" &&
      !Array.isArray(existingResponses.truvernReviewerIntelligence)
        ? (existingResponses.truvernReviewerIntelligence as Record<string, any>)
        : {};

    const existingCanonicalArtifact =
      existingResponses.canonicalGovernanceArtifact &&
      typeof existingResponses.canonicalGovernanceArtifact === "object" &&
      !Array.isArray(existingResponses.canonicalGovernanceArtifact)
        ? (existingResponses.canonicalGovernanceArtifact as Record<string, any>)
        : {};

    const canonicalFindings =
      Array.isArray(existingCanonicalArtifact.findings) &&
      existingCanonicalArtifact.findings.length > 0
        ? existingCanonicalArtifact.findings
        : Array.isArray(existingIntelligence.findings) &&
            existingIntelligence.findings.length > 0
          ? existingIntelligence.findings
          : [];

    if (canonicalFindings.length === 0) {
      return json(409, {
        ok: false,
        code: "FINDINGS_REQUIRED",
        error:
          "Generate findings before generating the review draft.",
      });
    }

    const canonicalRiskLevel =
      typeof existingCanonicalArtifact.riskLevel === "string"
        ? existingCanonicalArtifact.riskLevel.trim().toUpperCase()
        : "";

    const canonicalDecision =
      typeof existingCanonicalArtifact.decision === "string"
        ? existingCanonicalArtifact.decision.trim().toUpperCase()
        : "";

    if (!canonicalRiskLevel || !canonicalDecision) {
      return json(409, {
        ok: false,
        code: "CANONICAL_OUTCOME_REQUIRED",
        error:
          "Canonical governance outcome is required before generating the review draft.",
      });
    }

    const existingReleaseState = upper(existingResponses.releaseState);

    if (
      existingReleaseState === "RELEASED" ||
      existingReleaseState === "CONFIRMED"
    ) {
      return json(409, {
        ok: false,
        error:
          existingReleaseState === "CONFIRMED"
            ? "Confirmed Truvern outcomes are locked."
            : "Released Truvern outcomes are awaiting customer confirmation and cannot be regenerated.",
      });
    }

    const inferredRiskLevel =
      inferRiskLevel(vendor, assessmentRun);

    const inferredDecision =
      inferDecision(inferredRiskLevel);

    const nowIso = new Date().toISOString();

    const fallbackFindingsText = [
      buildFindings({
        vendor,
        assessmentRun: submittedAssessment || assessmentRun,
        riskLevel: inferredRiskLevel,
        decision: inferredDecision,
      }),
      "",
      "SUBMITTED QUESTIONNAIRE REVIEW",
      "",
      `Assessment ID: ${submittedAssessment?.id ?? "Not linked"}`,
      `Submitted answers reviewed: ${submittedAnswerCount}`,
      "",
      submittedAnswerSummary,
    ].join("\n");

    const canonicalOutcome =
      deriveCanonicalGovernanceOutcome({
        baseRiskLevel: canonicalRiskLevel,
        findings: canonicalFindings,
      });

    const riskLevel =
      canonicalRiskLevel;

    const decision =
      canonicalDecision;

    const canonicalFindingCount =
      canonicalFindings.length;

    const canonicalRemediationPlans =
      canonicalFindings.map((rawFinding: any, index: number) => {
        const finding =
          rawFinding &&
          typeof rawFinding === "object" &&
          !Array.isArray(rawFinding)
            ? rawFinding
            : {};

        const findingNumber =
          index + 1;

        const title =
          [
            finding.title,
            finding.findingTitle,
            finding.name,
            finding.controlTitle,
            finding.controlCode,
            finding.controlId,
          ]
            .find(
              (value) =>
                typeof value === "string" &&
                value.trim().length > 0,
            )
            ?.trim() ??
          `Governance finding ${findingNumber}`;

        const severity =
          typeof finding.severity === "string" &&
          finding.severity.trim().length > 0
            ? finding.severity.trim().toUpperCase()
            : "MODERATE";

        const recommendation =
          [
            finding.recommendation,
            finding.remediation,
            finding.remediationRecommendation,
            finding.correctiveAction,
            finding.description,
          ]
            .find(
              (value) =>
                typeof value === "string" &&
                value.trim().length > 0,
            )
            ?.trim() ??
          "Provide corrective action and evidence demonstrating that this governance finding has been remediated.";

        const evidenceCandidates =
          [
            finding.requiredEvidence,
            finding.evidenceRequired,
            finding.evidenceRequests,
            finding.requestedEvidence,
          ]
            .flatMap((value) =>
              Array.isArray(value)
                ? value
                : value == null
                  ? []
                  : [value],
            )
            .map((value) =>
              typeof value === "string"
                ? value.trim()
                : "",
            )
            .filter(Boolean);

        const requiredEvidence =
          evidenceCandidates.length > 0
            ? Array.from(
                new Set(evidenceCandidates),
              )
            : [
                `Evidence demonstrating remediation of: ${title}`,
              ];

        const attestationCandidates =
          [
            finding.requiredAttestation,
            finding.requiredAttestations,
            finding.attestationRequired === true
              ? `Attestation confirming remediation of: ${title}`
              : null,
          ]
            .flatMap((value) =>
              Array.isArray(value)
                ? value
                : value == null
                  ? []
                  : [value],
            )
            .map((value) =>
              typeof value === "string"
                ? value.trim()
                : "",
            )
            .filter(Boolean);

        const requiredAttestation =
          Array.from(
            new Set(attestationCandidates),
          );

        const findingReference =
          [
            finding.id,
            finding.findingId,
            finding.controlId,
            finding.controlCode,
            finding.controlKey,
          ]
            .find(
              (value) =>
                value !== null &&
                value !== undefined &&
                String(value).trim().length > 0,
            ) ?? findingNumber;

        return {
          id: `canonical-finding-${String(findingReference)}`,
          findingId:
            finding.id ??
            finding.findingId ??
            null,
          controlId:
            finding.controlId ??
            finding.controlKey ??
            null,
          controlCode:
            finding.controlCode ??
            null,
          title,
          severity,
          recommendation,
          requiredEvidence,
          requiredAttestation,
          releaseImpact:
            typeof finding.releaseImpact === "string" &&
            finding.releaseImpact.trim().length > 0
              ? finding.releaseImpact.trim()
              : "Release blocked until required remediation and evidence are reviewed and approved.",
          evidenceSignal:
            typeof finding.evidenceSignal === "string" &&
            finding.evidenceSignal.trim().length > 0
              ? finding.evidenceSignal.trim()
              : "CANONICAL_FINDING",
          status: "OPEN",
          blockerStatus: "OPEN",
          evidenceStatus: "REQUESTED",
          attestationStatus:
            requiredAttestation.length > 0
              ? "REQUESTED"
              : "NOT_REQUIRED",
          remediationRequired:
            finding.remediationRequired !== false,
          source: "CANONICAL_FINDINGS",
          sourceFindingIndex: index,
        };
      });

    const canonicalFollowUps =
      Array.isArray(existingCanonicalArtifact.conditionsAndFollowUps)
        ? existingCanonicalArtifact.conditionsAndFollowUps
        : Array.isArray(existingResponses.conditionsAndFollowUps)
          ? existingResponses.conditionsAndFollowUps
          : canonicalOutcome.followUps;

    const canonicalReleaseReady =
      typeof existingCanonicalArtifact.releaseReady === "boolean"
        ? existingCanonicalArtifact.releaseReady
        : canonicalOutcome.releaseReady;

    const generatedDraft = {
      schema: "truvern.vendor_review_response.v1",
      ...existingResponses,
      intent: "SAVE_DRAFT",
      assignmentType: "TRUVERN",
      decision,
      riskLevel,
      releaseState: "DRAFT",
      structuredAssessment: {
        executiveSummary: [
          `${vendor.name} completed a Truvern governance assessment review for operational, security, and vendor risk evaluation.`,
          ``,
          `Decision: ${decision}`,
          `Residual risk assessment: ${riskLevel}`,
        ].join("\n"),

        vendorOverview: {
          vendorName: vendor.name,
          category: vendor.category,
          criticality: vendor.criticality,
          vendorRiskScore: vendor.riskScore,
          vendorStatus: vendor.status,
        },

        assessmentScope: {
          assessmentStatus:
            submittedAssessment?.status ?? assessmentRun?.status ?? "REVIEW",
          assessmentCompletedAt:
            submittedAssessment?.submittedAt ?? assessmentRun?.completedAt ?? null,
          assessmentId:
            submittedAssessment?.id ?? null,
          assessmentRunId:
            assessmentRun?.id ?? null,
          submittedAnswerCount,
        },

        questionnaireReview: {
          assessmentId: submittedAssessment?.id ?? null,
          status: submittedAssessment?.status ?? null,
          submittedAt: submittedAssessment?.submittedAt ?? null,
          answerCount: submittedAnswerCount,
          answersReviewed: submittedAnswerSummary,
        },

        evidenceReviewed: [
          "Vendor review submission",
          `Submitted questionnaire answers (${submittedAnswerCount})`,
          "Operational metadata",
          "Vendor profile context",
          "Available evidence artifacts",
          "Risk evaluation indicators",
        ],

        riskAnalysis: {
          residualRisk: riskLevel,
          governanceDecision: decision,
          observations: [
            `Vendor submitted ${submittedAnswerCount} questionnaire answer${submittedAnswerCount === 1 ? "" : "s"} for governance review.`,
            "Vendor operational posture aligns with submitted assessment information.",
            canonicalFindingCount > 0
              ? `${canonicalFindingCount} canonical governance finding${canonicalFindingCount === 1 ? "" : "s"} require reviewer disposition.`
              : "No canonical governance findings were available for reviewer disposition.",
            "Residual risk classification reflects currently available evidence and assessment context.",
          ],
        },

        governanceRecommendation: {
          recommendation: decision,
          releaseReady: canonicalReleaseReady,
          requiresCustomerConfirmation: true,
        },

        conditionsAndFollowUps: canonicalFollowUps,

        truvernRemediation: {
          schema: "truvern.remediation_plan.v1",
          source: "CANONICAL_FINDINGS",
          generatedFromCanonicalFindings: true,
          findingCount: canonicalFindingCount,
          planCount: canonicalRemediationPlans.length,
          plans: canonicalRemediationPlans,
        },

        finalAssessment: [
          `This assessment was reviewed through Truvern governance workflows using submitted assessment materials, vendor operational context, evidence documentation, and risk evaluation procedures.`,
          ``,
          `Submitted questionnaire answers reviewed: ${submittedAnswerCount}.`,
          ``,
          `Based on the available assessment information and governance review process, Truvern determined that the current recommendation and residual risk classification accurately reflect the vendor's present operational and risk posture.`,
          ``,
          canonicalReleaseReady
            ? `This assessment outcome is eligible for governance release after required reviewer approval.`
            : `This assessment outcome remains blocked from governance release until required findings, evidence, attestations, or remediation are resolved and validated.`,
        ].join("\n"),
      },

findings:
        existingResponses.findings ?? fallbackFindingsText,
      generatedBy: "TRUVERN_REVIEW_DRAFT_ENGINE",
      intelligenceMode: "CANONICAL_FINDINGS",
      canonicalFindings,
      canonicalFindingCount,
      remediationPlans: canonicalRemediationPlans,
      remediationPlanCount: canonicalRemediationPlans.length,
      assessmentAnswerRowsForFindingsCount: assessmentAnswerRowsForFindings.length,
      draftGeneratedAt: nowIso,
      savedAt: nowIso,
      requiresHumanReview: true,
      automation: {
        engine: "TRUVERN_FINDINGS_ENGINE",
        version: "heuristic.v1",
        generatedAt: nowIso,
        source: "review_desk_generate_draft",
        assessmentRunId: assessmentRun?.id ?? null,
      assessmentId: submittedAssessment?.id ?? null,
      submittedAnswerCount,
        vendorId: vendor.id,
        humanReviewRequired: true,
      },
      completedAt:
        existingResponses.completedAt ?? null,
      releasedAt:
        existingResponses.releasedAt ?? null,
    };

    let responseId: number | null = null;

    const storedGeneratedResponses = {
      ...generatedDraft,

      findings:
        existingResponses.findings ?? generatedDraft.findings,

      executiveSummary:
        existingResponses.executiveSummary ??
        (generatedDraft as any).executiveSummary,

      finalAssessment:
        existingResponses.finalAssessment ??
        (generatedDraft as any).finalAssessment,

      finalRecommendation:
        existingResponses.finalRecommendation ??
        (generatedDraft as any).finalRecommendation,

      intelligenceMode: "CANONICAL_FINDINGS",

      canonicalFindings,

      canonicalFindingCount,

      assessmentAnswerRowsForFindingsCount:
        assessmentAnswerRowsForFindings.length,

      truvernReviewerIntelligence: {
        ...existingIntelligence,
        source:
          existingIntelligence.source ??
          "CANONICAL_FINDINGS",
        findings: canonicalFindings,
        assessmentAnswerRowsForFindingsCount:
          assessmentAnswerRowsForFindings.length,
      },

      canonicalGovernanceArtifact:
        existingCanonicalArtifact,

      generatedDraft: {
        ...generatedDraft,
        canonicalFindings,
        canonicalFindingCount,
        draftFindingsSource:
          "CANONICAL_FINDINGS",
      },
    };
    const storedGeneratedResponsesJson =
      JSON.parse(
        JSON.stringify(storedGeneratedResponses),
      ) as Prisma.InputJsonValue;

    if (existing?.id) {
      const updatedResponse =
        await updateReviewResponse({
          id: existing.id,
          data: {
            responses: storedGeneratedResponsesJson,
            draftSavedAt: new Date(),
            updatedAt: new Date(),
          },
          select: {
            id: true,
          },
        });
      responseId = updatedResponse.id;
    } else {
      const insertedResponse =
        await createReviewResponse({
          data: {
            organizationId: vendor.organizationId,
            reviewRequestId,
            reviewAssignmentId: assignmentId,
            responses: storedGeneratedResponsesJson,
            draftSavedAt: new Date(),
          },
          select: {
            id: true,
          },
        });
      responseId = insertedResponse.id;
    }
    await updateReviewAssignment({
      where: {
        id: assignmentId,
      },
      data: {
        status: "IN_PROGRESS",
      },
    });

    return json(200, {
      ok: true,
      responseId,
      assignmentId,
      vendorId: vendor.id,
      assessmentRunId: assessmentRun?.id ?? null,
      assessmentId: submittedAssessment?.id ?? null,
      submittedAnswerCount,
      releaseState: "DRAFT",
      decision,
      riskLevel,
      generatedBy: "TRUVERN_FINDINGS_ENGINE",
      requiresHumanReview: true,
    });
  } catch (error: any) {
    return json(500, {
      ok: false,
      error: safeStr(error?.message) || "Failed to generate draft.",
    });
  }
}
