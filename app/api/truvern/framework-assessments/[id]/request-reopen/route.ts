import { NextResponse } from "next/server";
import { governanceAuthErrorResponse } from "@/lib/auth/governance-auth-errors";
import { requireVendorAssessmentAccess } from "@/lib/auth/truvern-governance";
import prisma from "@/lib/prisma";
import { createNotification } from "@/lib/notifications/create-notification";
import { findTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { updateTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

type RouteContext = {
  params: Promise<{ id: string }>;
};

function parseId(value: string) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function parseOpsUsers() {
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

export async function POST(request: Request, context: RouteContext) {
  try {
    const { id: rawId } = await context.params;
    const id = parseId(rawId);

    if (!id) {
      return NextResponse.json(
        { ok: false, error: "Invalid assessment id." },
        { status: 400 },
      );
    }

    await requireVendorAssessmentAccess(id);

    const assessment = await findTruvernFrameworkAssessment({
      where: { id },
      select: {
        id: true,
        title: true,
        organizationId: true,
        vendorId: true,
        reviewAssignmentId: true,
        metadata: true,
      },
    });

    if (!assessment) {
      return NextResponse.json(
        { ok: false, error: "Assessment not found." },
        { status: 404 },
      );
    }

    const now = new Date().toISOString();

    await updateTruvernFrameworkAssessment({
      where: { id },
      data: {
        metadata: {
          ...((assessment.metadata || {}) as Record<string, unknown>),
          reopenRequested: true,
          reopenRequestedAt: now,
          reopenRequestSource: "vendor_portal",
        },
      },
    });

    const opsUsers = parseOpsUsers();

    for (const opsUser of opsUsers) {
      await createNotification({
        userId: isLikelyClerkUserId(opsUser) ? opsUser : null,
        organizationId: assessment.organizationId,
        type: "REVIEW_ASSIGNED",
        severity: "WARNING",
        title: `Vendor requested assessment reopen`,
        message: `${assessment.title} needs Truvern Ops review for reopening.`,
        href: assessment.reviewAssignmentId
          ? `/review-desk/${assessment.reviewAssignmentId}`
          : `/vendor-assessments/${assessment.id}`,
        metadataJson: {
          assessmentId: assessment.id,
          vendorId: assessment.vendorId,
          reviewAssignmentId: assessment.reviewAssignmentId,
          reopenRequested: true,
          opsRecipient: opsUser,
        },
      });
    }

    return NextResponse.redirect(
      new URL(`/vendor-assessments/${assessment.id}?reopenRequested=1`, request.url),
      { status: 303 },
    );
  } catch (error) {
    return governanceAuthErrorResponse(error);
  }
}
