
import { findOrganization as __dr9b_findOrganization } from "@/lib/repositories/organization-repository";
import { findFirstVendor as __dr9b_findFirstVendor } from "@/lib/repositories/vendor-repository";
import { persistApiAssessmentCount as __dr9b_persistApiAssessmentCount } from "@/lib/repositories/api-persistence-extension-repository";
import { persistApiReviewAssignmentCount as __dr9b_persistApiReviewAssignmentCount } from "@/lib/repositories/api-persistence-extension-repository";
import {
  NextRequest,
  NextResponse,
} from "next/server";
import prisma from "@/lib/prisma";
import {
  isTruvernOperator,
} from "@/lib/truvern-ops-access";
import {
  readTruvernReviewTemplateSelection,
} from "@/lib/repositories/truvern-review-template-repository";
import {
  launchAssessment,
} from "@/lib/services/assessment-launch-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const CONFIRMATION =
  "CREATE-R55-CONTROLLED-ASSESSMENT";

const CONTROLLED_ORGANIZATION_ID = 7;
const CONTROLLED_VENDOR_ID = 1;
const CONTROLLED_TEMPLATE_ID = 5;
const CONTROLLED_PLAN_TIER = "FREE";

function json(
  status: number,
  body: Record<string, unknown>,
) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function positiveInteger(
  value: unknown,
): number | null {
  const parsed =
    Number(
      String(value ?? "").trim(),
    );

  return Number.isInteger(parsed) &&
    parsed > 0
    ? parsed
    : null;
}

function normalizeEmail(
  value: unknown,
): string | null {
  const normalized =
    String(value ?? "")
      .trim()
      .toLowerCase();

  if (
    !normalized ||
    !normalized.includes("@")
  ) {
    return null;
  }

  return normalized;
}

function maskEmail(
  value: string,
): string {
  const at = value.indexOf("@");

  if (at <= 0) {
    return "***";
  }

  const local = value.slice(0, at);
  const domain = value.slice(at + 1);

  return `${
    local.length <= 1
      ? "*"
      : `${local[0]}***`
  }@${domain}`;
}

export async function POST(
  request: NextRequest,
) {
  const authorized =
    await isTruvernOperator();

  if (!authorized) {
    return json(403, {
      error: "Not authorized.",
    });
  }

  let body: Record<string, unknown>;

  try {
    body =
      (await request.json()) as
        Record<string, unknown>;
  } catch {
    return json(400, {
      error: "Valid JSON body required.",
    });
  }

  if (body.confirmation !== CONFIRMATION) {
    return json(400, {
      error:
        `confirmation must equal ${CONFIRMATION}.`,
    });
  }

  const requestedOrganizationId =
    positiveInteger(body.organizationId);

  const requestedVendorId =
    positiveInteger(body.vendorId);

  const requestedTemplateId =
    positiveInteger(body.templateId);

  const recipientEmail =
    normalizeEmail(body.recipientEmail);

  const recipientName =
    String(
      body.recipientName ?? "",
    ).trim() || null;

  if (
    requestedOrganizationId !==
      CONTROLLED_ORGANIZATION_ID ||
    requestedVendorId !==
      CONTROLLED_VENDOR_ID ||
    requestedTemplateId !==
      CONTROLLED_TEMPLATE_ID
  ) {
    return json(400, {
      error:
        "R55 canary identity must exactly match the frozen controlled organization, vendor, and template.",
    });
  }

  if (!recipientEmail) {
    return json(400, {
      error:
        "Valid recipientEmail is required.",
    });
  }

  const organizationId =
    CONTROLLED_ORGANIZATION_ID;

  const vendorId =
    CONTROLLED_VENDOR_ID;

  const templateId =
    CONTROLLED_TEMPLATE_ID;

  const organization =
    await __dr9b_findOrganization({
      where: {
        id: organizationId,
      },
      select: {
        id: true,
        name: true,
        planTier: true,
      },
    }, prisma);

  if (!organization) {
    return json(404, {
      error: "Organization not found.",
    });
  }

  if (
    String(organization.planTier) !==
    CONTROLLED_PLAN_TIER
  ) {
    return json(409, {
      error:
        "Controlled organization plan tier changed from the certified R55 baseline.",
    });
  }

  const vendor =
    await __dr9b_findFirstVendor({
      where: {
        id: vendorId,
        organizationId,
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        organizationId: true,
      },
    }, prisma);

  if (!vendor) {
    return json(404, {
      error:
        "Vendor not found in organization.",
    });
  }

  const template =
    await readTruvernReviewTemplateSelection({
      templateId,
      organizationId,
    });

  if (!template) {
    return json(404, {
      error:
        "Valid Truvern Review template not found.",
    });
  }

  const existingAssessmentCount =
    await __dr9b_persistApiAssessmentCount({
      where: {
        organizationId,
        vendorId,
        templateId,
      },
    }, prisma);

  if (existingAssessmentCount !== 0) {
    return json(409, {
      error:
        "Controlled canary requires zero existing matching assessments.",
      existingAssessmentCount,
    });
  }

  const activeAssignmentCount =
    await __dr9b_persistApiReviewAssignmentCount({
      where: {
        organizationId,
        vendorId,
        status: {
          in: [
            "PENDING",
            "IN_PROGRESS",
          ] as any,
        },
      } as any,
    }, prisma);

  if (activeAssignmentCount !== 0) {
    return json(409, {
      error:
        "Controlled canary requires zero active review assignments.",
      activeAssignmentCount,
    });
  }

  const result =
    await launchAssessment({
      vendorId,
      templateId,
      currentPlanTier:
        String(organization.planTier),
      title:
        `R55 Production Commercial Canary - ${vendor.name}`,
      vendorEmailOverride:
        recipientEmail,
      vendorContactNameOverride:
        recipientName,
      authorization: { kind: "CONTROLLED_OPS_CANARY" },
    });

  if (!result.ok) {
    return json(result.status, {
      error: result.error,
    });
  }

  if (result.reused) {
    return json(409, {
      error:
        "Controlled assessment unexpectedly reused an existing assessment.",
    });
  }

  return json(201, {
    ok: true,
    organizationId:
      organization.id,
    vendorId:
      vendor.id,
    templateId:
      template.id,
    assessmentId:
      result.assessmentId,
    assessmentRunId:
      result.assessmentRunId,
    reused:
      result.reused,
    recipientConfigured: true,
    recipientMasked:
      maskEmail(recipientEmail),
    vendorRecordMutated: false,
    reviewAssignmentCreated: false,
    creditReserved: false,
    emailSent: false,
    vendorPortalOpened: false,
  });
}