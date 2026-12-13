
import { persistApiTruvernFrameworkAssessmentFindFirst as __dr9b_persistApiTruvernFrameworkAssessmentFindFirst } from "@/lib/repositories/api-persistence-extension-repository";
import { createTruvernAssessmentResponses as __dr9b_createTruvernAssessmentResponses } from "@/lib/repositories/truvern-assessment-response-repository";
import { randomBytes, randomUUID } from "node:crypto";
import { sendAssessmentVendorLink } from "@/lib/communications/assessment-vendor-link";
import { sendFrameworkAssessmentVendorLink } from "@/lib/communications/framework-assessment-vendor-link";
import { findTruvernFramework } from "@/lib/repositories/truvern-framework-repository";
import { createTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { findOrganization } from "@/lib/repositories/organization-repository";
import { findVendor } from "@/lib/repositories/vendor-repository";
import { createReviewRequest, updateManyReviewRequest,
} from "@/lib/repositories/review-request-repository";
import { createAssessment, findFirstAssessment, updateManyAssessment,
} from "@/lib/repositories/assessment-repository";
import {
  canLaunchGovernanceTemplate,
  governanceTemplateGateMessage,
  isTruvernNist80053Template,
} from "@/lib/governance/template-access";
import { getCurrentOrgPlanTier } from "@/lib/billing/plan-access";
import { createNotification } from "@/lib/notifications/create-notification";
import { createReviewAssignment, findFirstReviewAssignment, updateReviewAssignment } from "@/lib/repositories/review-assignment-repository";
import {
  aggregateTruvernCreditLedger,
  acquireOrganizationReviewCreditLock,
} from "@/lib/repositories/review-credit-ledger-repository";
import {
  reserveReviewCredits,
} from "@/lib/services/review-credit-ledger-service";
import { acquireReviewAssignmentAdvisoryLock } from "@/lib/repositories/review-assignment-lock-repository";
import { readTruvernReviewTemplateSelection } from "@/lib/repositories/truvern-review-template-repository";
import {
  getGovernanceActor,
  requireGovernanceCapability,
} from "@/lib/auth/truvern-governance";
import { governanceAuthErrorResponse } from "@/lib/auth/governance-auth-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const CANONICAL_TRUVERN_FRAMEWORK_SLUG =
  "nist-800-53-rev5";

const CANONICAL_TRUVERN_FRAMEWORK_VERSION =
  "5.2.0";

const CANONICAL_TRUVERN_FRAMEWORK_QUESTION_COUNT =
  301;


type TruvernEntitlement = {
  allowed: boolean;
  reason: "credits" | "eligible_plan" | "override" | "insufficient";
  requiredCredits: number;
  availableCredits: number;
  reservedCredits: number;
  consumedCredits: number;
  eligiblePlan: string | null;
};

function safeInt(v: unknown) {
  const n = Number(String(v ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function safeMode(v: unknown): "internal" | "truvern" | null {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "internal" || s === "truvern") return s;
  return null;
}

function reviewCreditCost() {
  return 1;
}

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function upper(v: unknown) {
  return String(v ?? "").trim().toUpperCase();
}

function truthy(v: unknown) {
  if (typeof v === "boolean") return v;
  const s = String(v ?? "").trim().toLowerCase();
  return ["true", "1", "yes", "active", "enabled"].includes(s);
}

function parseTruvernOpsUsers() {
  if (process.env.VERCEL_ENV === "preview") {
    const configured = String(process.env.TRUVERN_OPS_USERS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);

    if (
      configured.length === 1 &&
      configured[0] === "user_3N2nVsIL1jzeq5ofoch7KScPQrd"
    ) {
      return ["user_3N2nVsIL1jzeq5ofoch7KScPQrd"];
    }

    return [];
  }

  return String(process.env.TRUVERN_OPS_USERS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isLikelyClerkUserId(value: string) {
  return value.startsWith("user_");
}
function readFirstString(obj: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  return null;
}

function hasActiveOverride(org: Record<string, unknown>) {
  const directOverride =
    truthy(org.truvernOpsOverride) ||
    truthy(org.truvernReviewOverride) ||
    truthy(org.truvernOverride) ||
    truthy(org.reviewOverride) ||
    truthy(org.hasTruvernAccess) ||
    truthy(org.hasTruvernReviewAccess);

  if (directOverride) return true;

  const overrideUntil =
    org.truvernOverrideUntil ??
    org.truvernOpsOverrideUntil ??
    org.truvernReviewOverrideUntil ??
    org.reviewOverrideUntil;

  if (typeof overrideUntil === "string" || overrideUntil instanceof Date) {
    const expiresAt = new Date(overrideUntil);
    if (Number.isFinite(expiresAt.getTime()) && expiresAt > new Date()) {
      return true;
    }
  }

  return false;
}

function resolveEligiblePlan(org: Record<string, unknown>) {
  const plan = upper(
    readFirstString(org, [
      "plan",
      "billingPlan",
      "subscriptionPlan",
      "planTier",
      "tier",
      "accessTier",
      "customerPlan",
      "organizationPlan",
    ]),
  );

  if (plan === "TRUVERN_UNLIMITED") {
    return plan;
  }

  return null;
}

async function getTruvernEntitlement(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  organizationId: number,
): Promise<TruvernEntitlement> {
  const cost = reviewCreditCost();
  const balanceAggregate =
    await aggregateTruvernCreditLedger({
      where: {
        organizationId,
        status: "POSTED",
      },
      _sum: {
        availableDelta: true,
        reservedDelta: true,
        consumedDelta: true,
      },
    }, tx);

  const availableCredits =
    balanceAggregate._sum.availableDelta ?? 0;

  const reservedCredits =
    balanceAggregate._sum.reservedDelta ?? 0;

  const consumedCredits =
    balanceAggregate._sum.consumedDelta ?? 0;

  const org =
    (await findOrganization(
      {
        where: { id: organizationId },
      },
      tx,
    )) ?? {};
  const eligiblePlan = resolveEligiblePlan(org);
  const override = hasActiveOverride(org);

  if (availableCredits >= cost) {
    return {
      allowed: true,
      reason: "credits",
      requiredCredits: cost,
      availableCredits,
      reservedCredits,
      consumedCredits,
      eligiblePlan,
    };
  }

  if (false && eligiblePlan) {
    return {
      allowed: true,
      reason: "eligible_plan",
      requiredCredits: cost,
      availableCredits,
      reservedCredits,
      consumedCredits,
      eligiblePlan,
    };
  }

  if (override) {
    return {
      allowed: true,
      reason: "override",
      requiredCredits: cost,
      availableCredits,
      reservedCredits,
      consumedCredits,
      eligiblePlan,
    };
  }

  return {
    allowed: false,
    reason: "insufficient",
    requiredCredits: cost,
    availableCredits,
    reservedCredits,
    consumedCredits,
    eligiblePlan,
  };
}


function buildVendorAssessmentToken() {
  return randomUUID().replaceAll("-", "");
}

function addDays(days: number) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

class ReviewDeskCreditRequiredError extends Error {
  constructor(
    public readonly responseBody: {
      ok: false;
      code: string;
      error: string;
      requiredCredits: number;
      availableCredits: number;
      reservedCredits: number;
      consumedCredits: number;
      eligiblePlan: TruvernEntitlement["eligiblePlan"];
      fundingUrl: string;
    },
  ) {
    super("TRUVERN_ACCESS_REQUIRED");
    this.name = "ReviewDeskCreditRequiredError";
  }
}

export async function POST(req: Request) {
  try {
    const { userId } = await auth();

    if (!userId) {
      return json(401, {
        ok: false,
        error: "Unauthorized",
      });
    }

    const actor = await getGovernanceActor();
    requireGovernanceCapability(actor, "assessment.manage");

    const body = await req.json().catch(() => null);
    const vendorId = safeInt(body?.vendorId);
    const assessmentId = safeInt(body?.assessmentId);
    const templateId = safeInt(body?.templateId);
    const mode = safeMode(body?.mode);

    const questionnaireKind =
      body?.questionnaireKind === "framework"
        ? "framework"
        : body?.questionnaireKind === "template"
          ? "template"
          : templateId
            ? "template"
            : null;

    const frameworkSlug =
      typeof body?.frameworkSlug === "string"
        ? body.frameworkSlug.trim()
        : "";

    const reviewerUserId =
      typeof body?.reviewerUserId === "string"
        ? body.reviewerUserId.trim()
        : "";

    const assignedReviewerName =
      typeof body?.assignedReviewerName === "string"
        ? body.assignedReviewerName.trim()
        : "";

    if (!vendorId) return json(400, { ok: false, error: "Missing vendorId" });
    if (!mode) return json(400, { ok: false, error: "Missing assignment mode" });

    const acceptedAcknowledgement = body?.acceptedAcknowledgement === true;

    if (mode === "truvern" && !acceptedAcknowledgement) {
      return json(400, {
        ok: false,
        code: "ACKNOWLEDGEMENT_REQUIRED",
        error:
          "Customer acknowledgement acceptance is required for Truvern Reviews.",
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const vendor = await findVendor(
        {
          where: { id: vendorId },
          select: {
            id: true,
            name: true,
            organizationId: true,
          },
        },
        tx,
      );

      if (!vendor) {
        return { status: 404, body: { ok: false, error: "Vendor not found" } };
      }

      if (
        actor.role !== "OPS" &&
        (
          actor.organizationId == null ||
          actor.organizationId !== vendor.organizationId
        )
      ) {
        return {
          status: 403,
          body: {
            ok: false,
            error: "Forbidden",
          },
        };
      }

      if (
        typeof vendor.organizationId !== "number" ||
        !Number.isSafeInteger(vendor.organizationId) ||
        vendor.organizationId <= 0
      ) {
        throw new Error(
          "REVIEW_CREDIT_ORGANIZATION_IDENTITY_INVALID",
        );
      }

      await acquireOrganizationReviewCreditLock(
        tx,
        vendor.organizationId,
      );

      await acquireReviewAssignmentAdvisoryLock(tx, {
        organizationId: vendor.organizationId,
        vendorId: vendor.id,
      });

      const lockedVendor = await findVendor(
        {
          where: { id: vendor.id },
          select: {
            id: true,
            name: true,
            organizationId: true,
          },
        },
        tx,
      );

      if (
        !lockedVendor ||
        lockedVendor.id !== vendor.id ||
        lockedVendor.organizationId !== vendor.organizationId ||
        lockedVendor.name !== vendor.name ||
        (
          actor.role !== "OPS" &&
          actor.organizationId !== lockedVendor.organizationId
        )
      ) {
        return {
          status: 409,
          body: {
            ok: false,
            code: "REVIEW_VENDOR_IDENTITY_CHANGED",
            error: "Vendor identity changed. Refresh and retry.",
          },
        };
      }
      let selectedTemplate:
        | {
            id: number;
            name: string;
            questionCount: number;
          }
        | null = null;

      let selectedFramework:
        | {
            id: number;
            slug: string;
            name: string;
            version: string | null;
            controls: Array<{
              questions: Array<{
                id: number;
              }>;
            }>;
          }
        | null = null;

      if (mode === "truvern") {
        if (questionnaireKind === "template") {
          if (!templateId) {
            return {
              status: 400,
              body: {
                ok: false,
                code: "TRUVERN_REVIEW_TEMPLATE_REQUIRED",
                error:
                  "Select an assessment template before requesting Truvern Review.",
              },
            };
          }

          selectedTemplate =
            await readTruvernReviewTemplateSelection(
              {
                templateId,
                organizationId: vendor.organizationId,
              },
              tx,
            );

          if (!selectedTemplate) {
            return {
              status: 400,
              body: {
                ok: false,
                code: "INVALID_TRUVERN_REVIEW_TEMPLATE",
                error:
                  "The selected assessment template is unavailable or does not belong to your organization.",
              },
            };
          }

          if (!isTruvernNist80053Template(selectedTemplate)) {
            return {
              status: 400,
              body: {
                ok: false,
                code: "INVALID_TRUVERN_REVIEW_TEMPLATE",
                error:
                  "Truvern Review requires the Truvern NIST 800-53 Governance Review questionnaire.",
              },
            };
          }

          if (selectedTemplate.questionCount < 1) {
            return {
              status: 400,
              body: {
                ok: false,
                code: "EMPTY_TRUVERN_REVIEW_TEMPLATE",
                error:
                  "The selected assessment template contains no questions.",
              },
            };
          }
        } else if (questionnaireKind === "framework") {
          if (
            frameworkSlug !==
            CANONICAL_TRUVERN_FRAMEWORK_SLUG
          ) {
            return {
              status: 400,
              body: {
                ok: false,
                code: "INVALID_TRUVERN_REVIEW_FRAMEWORK",
                error:
                  "The selected Truvern Review framework is unavailable.",
              },
            };
          }

          selectedFramework =
            await findTruvernFramework(
              {
                where: {
                  slug:
                    CANONICAL_TRUVERN_FRAMEWORK_SLUG,
                },
                select: {
                  id: true,
                  slug: true,
                  name: true,
                  version: true,
                  controls: {
                    select: {
                      questions: {
                        select: {
                          id: true,
                        },
                      },
                    },
                  },
                },
              },
              tx,
            );

          const frameworkQuestionCount =
            selectedFramework?.controls.reduce(
              (total, control) =>
                total + control.questions.length,
              0,
            ) ?? 0;

          if (
            !selectedFramework ||
            selectedFramework.slug !==
              CANONICAL_TRUVERN_FRAMEWORK_SLUG ||
            selectedFramework.version !==
              CANONICAL_TRUVERN_FRAMEWORK_VERSION ||
            frameworkQuestionCount !==
              CANONICAL_TRUVERN_FRAMEWORK_QUESTION_COUNT
          ) {
            return {
              status: 409,
              body: {
                ok: false,
                code: "TRUVERN_REVIEW_FRAMEWORK_NOT_READY",
                error:
                  "NIST SP 800-53 Rev. 5.2.0 is not ready for Truvern Review.",
              },
            };
          }
        } else {
          return {
            status: 400,
            body: {
              ok: false,
              code: "TRUVERN_REVIEW_QUESTIONNAIRE_REQUIRED",
              error:
                "Select a questionnaire before requesting Truvern Review.",
            },
          };
        }
      }
      if (mode === "internal") {
        const activeInternalAssignment =
          await findFirstReviewAssignment({
            where: {
              status: {
                in: ["PENDING", "IN_PROGRESS"],
              },
              assignmentType: "INTERNAL",
              reviewRequest: {
                is: {
                  vendorId: vendor.id,
                  organizationId: vendor.organizationId,
                  assessmentId,
                },
              },
            },
            select: {
              id: true,
              status: true,
              reviewRequestId: true,
            },
            orderBy: [
              { updatedAt: "desc" },
              { id: "desc" },
            ],
          }, tx);

        if (
          activeInternalAssignment?.id &&
          activeInternalAssignment.reviewRequestId
        ) {
          const internalExistingAssessment =
            assessmentId
              ? await findFirstAssessment(
                  {
                    where: {
                      id: assessmentId,
                      organizationId: vendor.organizationId,
                      vendorId: vendor.id,
                    },
                    select: {
                      id: true,
                      reviewAssignmentId: true,
                    },
                  },
                  tx,
                )
              : null;

          if (!internalExistingAssessment) {
            throw new Error(
              "The selected assessment could not be resolved for this vendor.",
            );
          }

          if (
            internalExistingAssessment.reviewAssignmentId &&
            internalExistingAssessment.reviewAssignmentId !==
              activeInternalAssignment.id
          ) {
            throw new Error(
              "The selected assessment is already linked to another review assignment.",
            );
          }

          if (!internalExistingAssessment.reviewAssignmentId) {
            await updateManyAssessment(
          {
            where: {
              id: internalExistingAssessment.id,
              organizationId: vendor.organizationId,
              vendorId: vendor.id,
            },
            data: {
              reviewAssignmentId: activeInternalAssignment.id,
            },
          },
          tx,
        );
          }

          return {
            status: 200,
            body: {
              ok: true,
              alreadyExists: true,
              requestId:
                activeInternalAssignment.reviewRequestId,
              assignmentId:
                activeInternalAssignment.id,
              mode,
              redirectUrl:
                `/review-desk/${activeInternalAssignment.id}`,
            },
          };
        }
      }

      let entitlement: TruvernEntitlement | null = null;
      if (mode === "truvern") {
        const activeAssignment =
          await findFirstReviewAssignment({
            where: {
              status: {
                in: ["PENDING", "IN_PROGRESS"],
              },
              reviewRequest: {
                is: {
                  vendorId: vendor.id,
                  organizationId: vendor.organizationId,
                },
              },
              OR: [
                {
                  note: {
                    contains: "truvern",
                    mode: "insensitive",
                  },
                },
                {
                  reviewRequest: {
                    is: {
                      title: {
                        contains: "truvern",
                        mode: "insensitive",
                      },
                    },
                  },
                },
                {
                  reviewRequest: {
                    is: {
                      note: {
                        contains: "truvern",
                        mode: "insensitive",
                      },
                    },
                  },
                },
              ],
            },
            select: {
              id: true,
              status: true,
              reviewRequestId: true,
            },
            orderBy: [
              { updatedAt: "desc" },
              { id: "desc" },
            ],
          }, tx);

        const active =
          activeAssignment?.reviewRequestId
            ? {
                assignmentId: activeAssignment.id,
                requestId: activeAssignment.reviewRequestId,
                status: activeAssignment.status,
              }
            : null;

        if (active?.assignmentId && active?.requestId) {
          return {
            status: 200,
            body: {
              ok: true,
              alreadyExists: true,
              requestId: active.requestId,
              assignmentId: active.assignmentId,
              mode,
              redirectUrl: `/vendors/${vendor.id}?managedReview=created&assignmentId=${active.assignmentId}#reviews`,
            },
          };
        }

        entitlement = await getTruvernEntitlement(tx, vendor.organizationId);

        if (
          !entitlement.allowed ||
          !Number.isSafeInteger(entitlement.availableCredits) ||
          entitlement.availableCredits < 1
        ) {
          return {
            status: 402,
            body: {
              ok: false,
              code: "TRUVERN_ACCESS_REQUIRED",
              error:
                "Truvern Expert Review requires an available Truvern credit and applicable review eligibility.",
              requiredCredits: 1,
              availableCredits: entitlement.availableCredits,
              reservedCredits: entitlement.reservedCredits,
              consumedCredits: entitlement.consumedCredits,
              eligiblePlan: entitlement.eligiblePlan,
              fundingUrl: "/billing/credits",
            },
          };
        }
      }

      const title =
        mode === "truvern"
          ? `Truvern Review - ${vendor.name}`
          : `Self-Managed Review - ${vendor.name}`;

      const note =
        mode === "truvern"
          ? "Requested from Governance Ops intake."
          : "Started from Governance Ops intake.";

      if (mode === "truvern" && body.acceptedAcknowledgement !== true) {
        return {
          status: 400,
          body: {
            ok: false,
            error:
              "Legal acknowledgement is required before starting a Truvern-Truvern Review.",
          },
        };
      }

      const legalAcknowledgement =
        mode === "truvern"
          ? {
              accepted: true,
              acceptedByUserId: userId,
              acceptedAt: new Date().toISOString(),
              acceptanceVersion: "TRV-LEGAL-1.0",
              statement:
                "Customer acknowledges that Truvern governance outcomes are operational governance assessments and not legal guarantees, certifications, warranties, or regulatory attestations.",
            }
          : null;

      const request = await createReviewRequest(
      {
        data: {
          organizationId: vendor.organizationId,
          vendorId: vendor.id,
          assessmentId,
          title,
          note,
          status: "REQUESTED",
          updatedAt: new Date(),
        },
        select: {
          id: true,
        },
      },
      tx,
    );

      if (!request?.id) {
        return {
          status: 500,
          body: { ok: false, error: "Failed to create review request" },
        };
      }

      const hasSelectedReviewer =
        mode === "internal" && Boolean(reviewerUserId) && Boolean(assignedReviewerName);

      const assignmentStatus =
        mode === "truvern"
          ? "PENDING"
          : hasSelectedReviewer
            ? "IN_PROGRESS"
            : "PENDING";

      const assignmentNote =
        mode === "truvern"
          ? "Truvern expert review requested."
          : "Internal review started.";

      const assignment = await createReviewAssignment(
      {
        data: {
          organizationId: vendor.organizationId,
          vendorId: vendor.id,
          reviewRequestId: request.id,
          assignmentType:
            mode === "truvern" ? "TRUVERN" : "INTERNAL",
          status: assignmentStatus,
          note: assignmentNote,
          reviewerUserId: reviewerUserId || null,
          assignedReviewerName:
            assignedReviewerName || null,
          reviewerName:
            assignedReviewerName || null,
          assignedTo:
            assignedReviewerName || null,
          startedAt:
            hasSelectedReviewer ? new Date() : null,
          claimedAt:
            hasSelectedReviewer ? new Date() : null,
          updatedAt: new Date(),
        },
        select: {
          id: true,
        },
      },
      tx,
    );

      if (!assignment?.id) {
        return {
          status: 500,
          body: { ok: false, error: "Failed to create review assignment" },
        };
      }
      // INTERNAL_ASSESSMENT_ASSIGNMENT_LINKAGE
      // A newly created Self-Managed Review owns its submitted
      // assessment immediately. Truvern Review retains its
      // questionnaire-specific linkage path below.
      if (mode === "internal") {
        const internalAssessment =
          assessmentId
            ? await findFirstAssessment(
                {
                  where: {
                    id: assessmentId,
                    organizationId: vendor.organizationId,
                    vendorId: vendor.id,
                  },
                  select: {
                    id: true,
                    reviewAssignmentId: true,
                  },
                },
                tx,
              )
            : null;

        if (!internalAssessment) {
          throw new Error(
            "The selected assessment could not be resolved for this vendor.",
          );
        }

        if (
          internalAssessment.reviewAssignmentId &&
          internalAssessment.reviewAssignmentId !== assignment.id
        ) {
          throw new Error(
            "The selected assessment is already linked to another review assignment.",
          );
        }

        if (!internalAssessment.reviewAssignmentId) {
          await updateManyAssessment(
          {
            where: {
              id: internalAssessment.id,
              organizationId: vendor.organizationId,
              vendorId: vendor.id,
            },
            data: {
              reviewAssignmentId: assignment.id,
            },
          },
          tx,
        );
        }
      }

      let reservation: Record<string, unknown> | null = null;

      if (mode === "truvern") {
        const opsUsers = parseTruvernOpsUsers();

        for (const opsUser of opsUsers) {
          await createNotification({
            userId: isLikelyClerkUserId(opsUser) ? opsUser : null,
            organizationId: vendor.organizationId,
            type: "REVIEW_ASSIGNED",
            severity: "INFO",
            title: `New Truvern Review - ${vendor.name}`,
            message:
              "A vendor was submitted to Truvern Ops for managed governance review.",
            href: `/review-desk/${assignment.id}`,
            metadataJson: {
              vendorId: vendor.id,
              vendorName: vendor.name,
              requestId: request.id,
              assignmentId: assignment.id,
              managedReview: true,
              assignmentType: "TRUVERN",
        reviewerName: "Truvern Review Team",
        assignedReviewerName: "Truvern Review Team",
        assignedTo: "Truvern Review Team",
              opsRecipient: opsUser,
            },
          }, tx);
        }

        if (opsUsers.length === 0) {
          await createNotification({
            userId: null,
            organizationId: null,
            type: "REVIEW_ASSIGNED",
            severity: "INFO",
            title: `New Truvern Review - ${vendor.name}`,
            message:
              "A vendor was submitted to Truvern Ops for managed governance review.",
            href: `/review-desk/${assignment.id}`,
            metadataJson: {
              vendorId: vendor.id,
              vendorName: vendor.name,
              requestId: request.id,
              assignmentId: assignment.id,
              managedReview: true,
              assignmentType: "TRUVERN",
        reviewerName: "Truvern Review Team",
        assignedReviewerName: "Truvern Review Team",
        assignedTo: "Truvern Review Team",
              opsRecipient: "fallback-org-notification",
            },
          }, tx);
        }
      }

      if (mode === "truvern") {
        if (!entitlement) {
          throw new Error(
            "REVIEW_CREDIT_ENTITLEMENT_MISSING",
          );
        }

        if (
          typeof userId !== "string" ||
          !userId.trim()
        ) {
          throw new Error(
            "REVIEW_CREDIT_ACTOR_IDENTITY_INVALID",
          );
        }

        const creditReservation = await reserveReviewCredits(
          tx,
          {
            organizationId: vendor.organizationId,
            assignmentId: assignment.id,
            reviewRequestId: request.id,
            vendorId: vendor.id,
            actorUserId: userId,
            cost: 1,
            source: "review_desk_assignment",
            metadata: {
              vendorName: vendor.name,
              requestId: request.id,
              managedReview: true,
              assignmentType: "TRUVERN",
              reviewerName: "Truvern Review Team",
              assignedReviewerName: "Truvern Review Team",
              assignedTo: "Truvern Review Team",
              opsRecipient: "fallback-org-notification",
              entitlementReason: entitlement.reason,
              legalAcknowledgement,
            },
          },
        );

        if (!creditReservation.ok) {
          throw new ReviewDeskCreditRequiredError({
            ok: false,
            code: "TRUVERN_ACCESS_REQUIRED",
            error: "Truvern Expert Review requires an available Truvern credit.",
            requiredCredits: 1,
            availableCredits: creditReservation.availableCredits,
            reservedCredits: entitlement.reservedCredits,
            consumedCredits: entitlement.consumedCredits,
            eligiblePlan: entitlement.eligiblePlan,
            fundingUrl: "/billing/credits",
          });
        }

        if (creditReservation.reservedCredits !== 1) {
          throw new Error(
            "REVIEW_CREDIT_RESERVATION_RESULT_INVALID",
          );
        }

        reservation = {
          eventKey: creditReservation.eventKey,
          reservedCredits: creditReservation.reservedCredits,
          entitlementReason: entitlement.reason,
          eligiblePlan: entitlement.eligiblePlan,
        };
      }


      let resolvedAssessmentId =
        assessmentId ?? null;

      let resolvedFrameworkAssessmentId:
        number | null =
        null;

      // AUTO_LAUNCH_TRUVERN_VENDOR_QUESTIONNAIRE
      // Truvern Review requests immediately create a vendor questionnaire token.
      if (
        mode === "truvern" &&
        questionnaireKind === "template"
      ) {
        const template = selectedTemplate;

        if (!template) {
          throw new Error(
            "Selected Truvern Review template was not resolved.",
          );
        }

        if (assessmentId) {
          const existingAssessment =
            await findFirstAssessment(
              {
                where: {
                  id: assessmentId,
                  organizationId: vendor.organizationId,
                  vendorId: vendor.id,
                },
                select: {
                  id: true,
                  templateId: true,
                  reviewAssignmentId: true,
                },
              },
              tx,
            );

          if (!existingAssessment) {
            throw new Error(
              "The selected assessment could not be resolved for this vendor.",
            );
          }

          if (
            existingAssessment.templateId !== template.id
          ) {
            throw new Error(
              "The selected assessment does not use the selected Truvern Review template.",
            );
          }

          if (
            existingAssessment.reviewAssignmentId &&
            existingAssessment.reviewAssignmentId !== assignment.id
          ) {
            throw new Error(
              "The selected assessment is already linked to another review assignment.",
            );
          }

          if (!existingAssessment.reviewAssignmentId) {
            const bindingResult = await updateManyAssessment(
              {
                where: {
                  id: assessmentId,
                  organizationId: vendor.organizationId,
                  vendorId: vendor.id,
                  reviewAssignmentId: null,
                },
                data: {
                  reviewAssignmentId: assignment.id,
                },
              },
              tx,
            );

            if (bindingResult.count !== 1) {
              throw new Error(
                "Failed to bind the existing assessment to its review assignment.",
              );
            }
          }
        } else {
          const existingAssessment =
            await findFirstAssessment(
              {
                where: {
                  reviewAssignmentId: assignment.id,
                },
                select: { id: true },
              },
              tx,
            );

          if (existingAssessment?.id) {
            resolvedAssessmentId =
              existingAssessment.id;
          } else {
            const token =
              randomBytes(24).toString("hex");

            const createdAssessment = await createAssessment(
          {
            data: {
              organizationId: vendor.organizationId,
              vendorId: vendor.id,
              templateId: template.id,
              reviewAssignmentId: assignment.id,
              title:
                `${template.name ?? "Truvern Review Questionnaire"} for ${vendor.name}`,
              status: "LAUNCHED",
              token,
              vendorEmail: null,
              vendorContactName: null,
              launchedAt: new Date(),
              dueAt: addDays(14),
              isVendorSubmitted: false,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
            select: {
              id: true,
            },
          },
          tx,
        );

            if (!createdAssessment?.id) {
              throw new Error(
                "Failed to create the Truvern Review questionnaire.",
              );
            }

            resolvedAssessmentId =
              createdAssessment.id;

            const linkedRequestResult =
        await updateManyReviewRequest(
          {
            where: {
              id: request.id,
              organizationId: vendor.organizationId,
              vendorId: vendor.id,
              assessmentId: null,
            },
            data: {
              assessmentId: createdAssessment.id,
              updatedAt: new Date(),
            },
          },
          tx,
        );

      const linkedRequestCount =
        linkedRequestResult.count;

            if (linkedRequestCount !== 1) {
              throw new Error(
                "Failed to link the Truvern Review questionnaire to its review request.",
              );
            }
          }
        }

          await updateReviewAssignment(
            {
              where: {
                id: assignment.id,
              },
              data: {
                reviewerName: "Truvern Review Team",
                assignedReviewerName: "Truvern Review Team",
                assignedTo: "Truvern Review Team",
              },
            },
            tx,
          );
        }

      if (
        mode === "truvern" &&
        questionnaireKind === "framework"
      ) {
        const framework = selectedFramework;

        if (!framework) {
          throw new Error(
            "Selected Truvern Review framework was not resolved.",
          );
        }

        const existingFrameworkAssessment =
          await __dr9b_persistApiTruvernFrameworkAssessmentFindFirst({
            where: {
              reviewAssignmentId:
                assignment.id,
              organizationId:
                vendor.organizationId,
              vendorId:
                vendor.id,
              frameworkId:
                framework.id,
            },
            select: {
              id: true,
            },
            orderBy: {
              id: "desc",
            },
          }, tx);

        if (existingFrameworkAssessment?.id) {
          resolvedFrameworkAssessmentId =
            existingFrameworkAssessment.id;
        } else {
          const createdFrameworkAssessment =
            await createTruvernFrameworkAssessment(
              {
                data: {
                  frameworkId:
                    framework.id,
                  organizationId:
                    vendor.organizationId,
                  vendorId:
                    vendor.id,
                  reviewAssignmentId:
                    assignment.id,
                  title:
                    `${framework.name} for ${vendor.name}`,
                  status:
                    "DRAFT",
                  metadata: {
                    source:
                      "truvern-managed-review",
                    frameworkSlug:
                      framework.slug,
                    frameworkVersion:
                      framework.version,
                    questionCount:
                      CANONICAL_TRUVERN_FRAMEWORK_QUESTION_COUNT,
                    managedReviewDueAt:
                      addDays(14).toISOString(),
                    managedReviewDueDays:
                      14,
                  },
                },
              },
              tx,
            );

          resolvedFrameworkAssessmentId =
            createdFrameworkAssessment.id;

          const frameworkQuestions =
            framework.controls.flatMap(
              (control) =>
                control.questions,
            );

          if (
            frameworkQuestions.length !==
            CANONICAL_TRUVERN_FRAMEWORK_QUESTION_COUNT
          ) {
            throw new Error(
              "Canonical Truvern Review framework question count changed during launch.",
            );
          }

          await __dr9b_createTruvernAssessmentResponses({
            data:
              frameworkQuestions.map(
                (question) => ({
                  assessmentId:
                    createdFrameworkAssessment.id,
                  questionId:
                    question.id,
                  score:
                    null,
                  metadata: {
                    prebuilt:
                      true,
                    createdFromFrameworkSlug:
                      framework.slug,
                  },
                }),
              ),
            skipDuplicates:
              true,
          }, tx);
        }

        await updateReviewAssignment(
          {
            where: {
              id: assignment.id,
            },
            data: {
              reviewerName: "Truvern Review Team",
              assignedReviewerName: "Truvern Review Team",
              assignedTo: "Truvern Review Team",
            },
          },
          tx,
        );
      }

      return {
        status: 200,
        body: {
          ok: true,
          requestId: request.id,
          assignmentId: assignment.id,
          assessmentId:
            resolvedAssessmentId,
          frameworkAssessmentId:
            resolvedFrameworkAssessmentId,
          questionnaireKind:
            mode === "truvern"
              ? questionnaireKind
              : null,
          mode,
          reservation,
          legalAcknowledgement,
          redirectUrl: `/vendors/${vendor.id}?managedReview=created&assignmentId=${assignment.id}#reviews`,
        },
      };
    }, {
      isolationLevel: "ReadCommitted",
    });

    if (
      result.status === 200 &&
      result.body.mode === "truvern" &&
      result.body.alreadyExists !== true
    ) {
      try {
        const deliveryAssessmentId =
          result.body.assessmentId;

        const deliveryFrameworkAssessmentId =
          result.body.frameworkAssessmentId;

        const deliveryQuestionnaireKind =
          result.body.questionnaireKind;

        let vendorDelivery:
          Awaited<
            ReturnType<
              typeof sendAssessmentVendorLink
            >
          >;

        if (
          deliveryQuestionnaireKind ===
          "framework"
        ) {
          if (
            !Number.isInteger(
              deliveryFrameworkAssessmentId,
            ) ||
            Number(
              deliveryFrameworkAssessmentId,
            ) <= 0
          ) {
            throw new Error(
              "Truvern Review committed without an exact framework assessment identity for vendor delivery.",
            );
          }

          vendorDelivery =
            await sendFrameworkAssessmentVendorLink({
              assessmentId:
                Number(
                  deliveryFrameworkAssessmentId,
                ),
              mode:
                "AUTO_ONCE",
            });
        } else {
          if (
            !Number.isInteger(
              deliveryAssessmentId,
            ) ||
            Number(deliveryAssessmentId) <= 0
          ) {
            throw new Error(
              "Truvern Review committed without an exact assessment identity for vendor delivery.",
            );
          }

          vendorDelivery =
            await sendAssessmentVendorLink({
              assessmentId:
                Number(deliveryAssessmentId),
              mode:
                "AUTO_ONCE",
            });
        }
        return json(result.status, {
          ...result.body,
          vendorDelivery: {
            sent:
              vendorDelivery.sent,
            alreadySent:
              vendorDelivery.alreadySent,
            failed: false,
            error: null,
          },
        });
      } catch (deliveryError) {
        console.error(
          "TRUVERN_ASSIGNMENT_VENDOR_DELIVERY_ERROR",
          {
            assignmentId:
              result.body.assignmentId,
            error:
              deliveryError instanceof Error
                ? deliveryError.message
                : String(deliveryError),
          },
        );

        return json(result.status, {
          ...result.body,
          vendorDelivery: {
            sent: false,
            alreadySent: false,
            failed: true,
            error:
              "Truvern Review was created, but the vendor invitation could not be delivered automatically.",
          },
        });
      }
    }

    return json(result.status, result.body);
  } catch (error) {
    if (error instanceof ReviewDeskCreditRequiredError) {
      return json(402, error.responseBody);
    }

    const authorizationResponse =
      governanceAuthErrorResponse(error);

    if (authorizationResponse) {
      authorizationResponse.headers.set(
        "cache-control",
        "no-store"
      );
      return authorizationResponse;
    }

    console.error(
      "TRUVERN_ASSIGNMENT_CREATE_ERROR",
      error
    );

    return json(500, {
      ok: false,
      error: "Failed to create review assignment",
    });
  }
}
