import crypto from "node:crypto";
import prisma from "@/lib/prisma";
import { resolveOrganizationPlanTier } from "@/lib/billing/organization-plan";
import { canAccessTier } from "@/lib/billing/plan-access";
import {
  canLaunchGovernanceTemplate,
  governanceTemplateGateMessage,
} from "@/lib/governance/template-access";
import type { CustomerOrganizationActor } from "@/lib/auth/customer-organization-access";
import { getStrictCustomerOrganizationActor } from "@/lib/auth/strict-customer-organization-actor";
import { isTruvernOperator } from "@/lib/truvern-ops-access";
import {
  insertAssessmentLaunchRun,
  readAssessmentLaunchTemplate,
} from "@/lib/repositories/assessment-launch-repository";

export type AssessmentLaunchPlanTier =
  | "FREE"
  | "PRO"
  | "ENTERPRISE"
  | string;

export type LaunchAuthorization =
  | {
      kind: "CUSTOMER";
      actor: CustomerOrganizationActor;
    }
  | {
      kind: "CONTROLLED_OPS_CANARY";
    };
export type LaunchAssessmentInput = {
  vendorId: number;
  templateId: number;
  currentPlanTier?: AssessmentLaunchPlanTier;
  authorization: LaunchAuthorization;
  title?: string | null;
  dueAt?: Date | null;
  vendorEmailOverride?: string | null;
  vendorContactNameOverride?: string | null;
};

export type LaunchAssessmentSuccess = {
  ok: true;
  reused: boolean;
  id: number;
  assessmentId: number;
  assessmentRunId: number | null;
  token: string;
  vendorUrl: string;
  redirectUrl: string;
};

export type LaunchAssessmentFailure = {
  ok: false;
  status: 400 | 403 | 404;
  error: string;
};

export type LaunchAssessmentResult =
  | LaunchAssessmentSuccess
  | LaunchAssessmentFailure;

type AssessmentTemplateRow = {
  id: number;
  name: string;
  accessTier: string | null;
  source: string | null;
  origin: string | null;
  isSystem: boolean;
  isActive: boolean;
};

function generateToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

function createSuccessResult(input: {
  assessmentId: number;
  assessmentRunId: number | null;
  token: string;
  reused: boolean;
}): LaunchAssessmentSuccess {
  return {
    ok: true,
    reused: input.reused,
    id: input.assessmentId,
    assessmentId: input.assessmentId,
    assessmentRunId: input.assessmentRunId,
    token: input.token,
    vendorUrl:
      `/vendor-assessment/${input.token}`,
    redirectUrl:
      `/assessments/${input.assessmentId}/launch`,
  };
}

export async function launchAssessment(
  input: LaunchAssessmentInput,
): Promise<LaunchAssessmentResult> {
  if (
    !Number.isSafeInteger(input.vendorId) ||
    input.vendorId <= 0
  ) {
    return {
      ok: false,
      status: 400,
      error: "Invalid vendor id.",
    };
  }

  if (
    !Number.isSafeInteger(input.templateId) ||
    input.templateId <= 0
  ) {
    return {
      ok: false,
      status: 400,
      error: "Template is required.",
    };
  }

  const context = input.authorization;

  if (!context || typeof context !== "object") {
    return { ok: false, status: 403, error: "Launch authorization required." };
  }

  let authorizedOrganizationId: number;
  let effectivePlanTier: "FREE" | "PRO" | "ENTERPRISE";

  if (context.kind === "CUSTOMER") {
    const verified = await getStrictCustomerOrganizationActor();
    const claimed = context.actor;

    if (
      !verified ||
      !claimed ||
      verified.userId !== claimed.userId ||
      verified.dbUserId !== claimed.dbUserId ||
      verified.organizationId !== claimed.organizationId ||
      verified.role !== claimed.role ||
      !["OWNER", "ADMIN", "ANALYST"].includes(verified.role)
    ) {
      return { ok: false, status: 403, error: "Launch not authorized." };
    }

    if (
      input.vendorEmailOverride !== undefined ||
      input.vendorContactNameOverride !== undefined
    ) {
      return { ok: false, status: 403, error: "Customer overrides not authorized." };
    }

    authorizedOrganizationId = verified.organizationId;

    effectivePlanTier = await resolveOrganizationPlanTier(
      authorizedOrganizationId,
    );
  } else if (context.kind === "CONTROLLED_OPS_CANARY") {
    if (
      !(await isTruvernOperator()) ||
      input.vendorId !== 1 ||
      input.templateId !== 5 ||
      String(input.currentPlanTier).toUpperCase() !== "FREE"
    ) {
      return { ok: false, status: 403, error: "Controlled Ops launch not authorized." };
    }

    authorizedOrganizationId = 7;
    effectivePlanTier = "FREE";
  } else {
    return { ok: false, status: 403, error: "Invalid launch authorization." };
  }
  const vendor = await prisma.vendor.findFirst({
    where: {
      id: input.vendorId,
      organizationId: authorizedOrganizationId,
      deletedAt: null,
    },
    select: {
      id: true,
      name: true,
      organizationId: true,
      contactName: true,
      contactEmail: true,
    },
  });

  if (!vendor) {
    return {
      ok: false,
      status: 404,
      error: "Vendor not found.",
    };
  }

  const templateRows =
    await readAssessmentLaunchTemplate(input.templateId);

  const template = templateRows[0] ?? null;

  if (!template || !template.isActive) {
    return {
      ok: false,
      status: 404,
      error: "Template not found or inactive.",
    };
  }

  if (context.kind === "CUSTOMER") {
    const customTemplate =
      template.source === "CUSTOM" &&
      template.isSystem === false;

    const systemTemplate =
      template.source === "SYSTEM" &&
      template.isSystem === true;

    if (!customTemplate && !systemTemplate) {
      return {
        ok: false,
        status: 403,
        error: "Template classification not authorized.",
      };
    }

    if (customTemplate) {
      if (
        !Number.isSafeInteger(template.creatorUserId) ||
        template.creatorUserId !== context.actor.dbUserId ||
        !Number.isSafeInteger(template.organizationId) ||
        Number(template.organizationId) <= 0 ||
        typeof template.sourceClerkOrganizationId !== "string" ||
        template.sourceClerkOrganizationId.trim().length === 0
      ) {
        return {
          ok: false,
          status: 403,
          error: "Template not authorized.",
        };
      }
    }

    if (
      effectivePlanTier !== "FREE" &&
      effectivePlanTier !== "PRO" &&
      effectivePlanTier !== "ENTERPRISE"
    ) {
      return {
        ok: false,
        status: 403,
        error: "Organization plan not authorized.",
      };
    }

    if (
      template.accessTier !== null &&
      template.accessTier !== "FREE" &&
      template.accessTier !== "PRO" &&
      template.accessTier !== "ENTERPRISE"
    ) {
      return {
        ok: false,
        status: 403,
        error: "Template access tier not authorized.",
      };
    }

    if (
      !canLaunchGovernanceTemplate(
        template,
        effectivePlanTier,
      )
    ) {
      return {
        ok: false,
        status: 403,
        error: governanceTemplateGateMessage(),
      };
    }

    if (
      !canAccessTier(
        effectivePlanTier,
        template.accessTier,
      )
    ) {
      return {
        ok: false,
        status: 403,
        error: "Membership upgrade required.",
      };
    }
  } else {
    if (
      template.source !== "SYSTEM" ||
      template.isSystem !== true
    ) {
      return {
        ok: false,
        status: 403,
        error: "Controlled template not authorized.",
      };
    }
  }

  const now = new Date();

  const existingAssessment =
    await prisma.assessment.findFirst({
      where: {
        organizationId: vendor.organizationId,
        vendorId: vendor.id,
        templateId: template.id,
        isVendorSubmitted: false,
        status: {
          in: [
            "LAUNCHED",
            "IN_PROGRESS",
            "DRAFT",
          ] as any,
        },
      } as any,
      orderBy: {
        id: "desc",
      },
      select: {
        id: true,
        token: true,
      },
    });

  const hasVendorSnapshotOverride =
    input.vendorEmailOverride !== undefined ||
    input.vendorContactNameOverride !== undefined;

  if (
    existingAssessment?.token &&
    !hasVendorSnapshotOverride
  ) {
    let existingRun =
      await prisma.assessmentRun.findFirst({
        where: {
          assessmentId: existingAssessment.id,
          organizationId: vendor.organizationId,
          vendorId: vendor.id,
          templateId: template.id,
        },
        orderBy: {
          id: "desc",
        },
        select: {
          id: true,
        },
      });

    if (!existingRun) {
      const insertedRuns = await insertAssessmentLaunchRun({
        organizationId: vendor.organizationId,
        vendorId: vendor.id,
        assessmentId: existingAssessment.id,
        templateId: template.id,
        startedAt: now,
      });

      existingRun = insertedRuns[0] ?? null;
    }

    return createSuccessResult({
      assessmentId: existingAssessment.id,
      assessmentRunId:
        existingRun?.id ?? null,
      token: existingAssessment.token,
      reused: true,
    });
  }

  const token = generateToken();

  const assessment =
    await prisma.assessment.create({
      data: {
        organizationId: vendor.organizationId,
        vendorId: vendor.id,
        templateId: template.id,
        status: "LAUNCHED" as any,
        title:
          input.title?.trim() ||
          `${template.name} for ${vendor.name}`,
        dueAt: input.dueAt ?? null,
        token,
        vendorEmail:
          input.vendorEmailOverride !== undefined
            ? input.vendorEmailOverride?.trim().toLowerCase() || null
            : vendor.contactEmail,
        vendorContactName:
          input.vendorContactNameOverride !== undefined
            ? input.vendorContactNameOverride?.trim() || null
            : vendor.contactName,
        launchedAt: now,
        startedAt: now,
        completionPercent: 0,
        isVendorSubmitted: false,
      } as any,
      select: {
        id: true,
        token: true,
      },
    });

  if (!assessment.token) {
    throw new Error(
      "Assessment launch completed without a vendor portal token.",
    );
  }

  const insertedRuns = await insertAssessmentLaunchRun({
    organizationId: vendor.organizationId,
    vendorId: vendor.id,
    assessmentId: assessment.id,
    templateId: template.id,
    startedAt: now,
  });

  const run = insertedRuns[0];

  if (!run) {
    throw new Error(
      "Assessment launch failed to create an assessment run.",
    );
  }

  return createSuccessResult({
    assessmentId: assessment.id,
    assessmentRunId: run.id,
    token: assessment.token,
    reused: false,
  });
}
