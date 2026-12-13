
import { persistApiRemediationPackageFindUnique as __dr9b_persistApiRemediationPackageFindUnique } from "@/lib/repositories/api-persistence-extension-repository";
import { persistApiRemediationMessageFindMany as __dr9b_persistApiRemediationMessageFindMany } from "@/lib/repositories/api-persistence-extension-repository";
import { persistApiRemediationMessageCreate as __dr9b_persistApiRemediationMessageCreate } from "@/lib/repositories/api-persistence-extension-repository";
import { NextResponse } from "next/server";
import { governanceAuthErrorResponse } from "@/lib/auth/governance-auth-errors";
import {
  requireGovernanceCapability,
  requireReviewerAccess,
} from "@/lib/auth/truvern-governance";
import prisma from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const REVIEWER_INTERNAL_VISIBILITY =
  "REVIEWER_INTERNAL";

type Props = {
  params: Promise<{ id: string }> | { id: string };
};

function safeStr(value: unknown) {
  return String(value ?? "").trim();
}

function canAccessPackage(
  actor: Awaited<ReturnType<typeof requireReviewerAccess>>,
  pkg: { organizationId: number },
) {
  requireGovernanceCapability(
    actor,
    "assessment.review",
  );

  if (
    actor.role === "OPS" ||
    actor.role === "TRUVERN_REVIEWER"
  ) {
    return true;
  }

  if (actor.organizationId == null) {
    return false;
  }

  return actor.organizationId === pkg.organizationId;
}

async function loadPackage(packageId: number) {
  return __dr9b_persistApiRemediationPackageFindUnique({
    where: {
      id: packageId,
    },
    select: {
      id: true,
      reviewAssignmentId: true,
      vendorId: true,
      organizationId: true,
      sourceKey: true,
    },
  }, prisma);
}

export async function GET(
  _request: Request,
  props: Props,
) {
  try {
    const actor =
      await requireReviewerAccess();

    const resolved =
      await props.params;

    const packageId =
      Number(resolved.id);

    if (!Number.isFinite(packageId) || packageId <= 0) {
      return NextResponse.json(
        {
          ok: false,
          error: "Remediation package id required.",
        },
        {
          status: 400,
        },
      );
    }

    const pkg =
      await loadPackage(packageId);

    if (!pkg) {
      return NextResponse.json(
        {
          ok: false,
          error: "Remediation package not found.",
        },
        {
          status: 404,
        },
      );
    }

    if (!canAccessPackage(actor, pkg)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Reviewer does not have access to this remediation package.",
        },
        {
          status: 403,
        },
      );
    }

    const comments =
      await __dr9b_persistApiRemediationMessageFindMany({
        where: {
          packageId: pkg.id,
          visibility:
            REVIEWER_INTERNAL_VISIBILITY,
        },
        select: {
          id: true,
          authorType: true,
          authorId: true,
          authorName: true,
          message: true,
          visibility: true,
          createdAt: true,
        },
        orderBy: [
          {
            createdAt: "asc",
          },
          {
            id: "asc",
          },
        ],
      }, prisma);

    return NextResponse.json({
      ok: true,
      comments,
    });
  } catch (error: any) {
    const authError =
      governanceAuthErrorResponse(error);

    if (authError) {
      return authError;
    }
    return NextResponse.json(
      {
        ok: false,
        error: String(
          error?.message ||
            "Unable to load reviewer comments.",
        ),
      },
      {
        status: 500,
      },
    );
  }
}

export async function POST(
  request: Request,
  props: Props,
) {
  try {
    const actor =
      await requireReviewerAccess();

    const resolved =
      await props.params;

    const packageId =
      Number(resolved.id);

    if (!Number.isFinite(packageId) || packageId <= 0) {
      return NextResponse.json(
        {
          ok: false,
          error: "Remediation package id required.",
        },
        {
          status: 400,
        },
      );
    }

    const pkg =
      await loadPackage(packageId);

    if (!pkg) {
      return NextResponse.json(
        {
          ok: false,
          error: "Remediation package not found.",
        },
        {
          status: 404,
        },
      );
    }

    if (!canAccessPackage(actor, pkg)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Reviewer does not have access to this remediation package.",
        },
        {
          status: 403,
        },
      );
    }

    const body =
      await request
        .json()
        .catch(() => ({}));

    const message =
      safeStr(body?.message);

    if (!message) {
      return NextResponse.json(
        {
          ok: false,
          error: "Reviewer comment cannot be empty.",
        },
        {
          status: 400,
        },
      );
    }

    if (message.length > 8000) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Reviewer comment cannot exceed 8000 characters.",
        },
        {
          status: 400,
        },
      );
    }

    const authorType =
      actor.role === "OPS"
        ? "OPS"
        : "REVIEWER";

    const authorName =
      actor.role === "OPS"
        ? "Truvern Ops"
        : "Reviewer";

    const comment =
      await __dr9b_persistApiRemediationMessageCreate({
        data: {
          packageId:
            pkg.id,

          reviewAssignmentId:
            pkg.reviewAssignmentId,

          vendorId:
            pkg.vendorId,

          organizationId:
            pkg.organizationId,

          authorType,

          authorId:
            actor.userId,

          authorName,

          message,

          visibility:
            REVIEWER_INTERNAL_VISIBILITY,
        },
        select: {
          id: true,
          authorType: true,
          authorId: true,
          authorName: true,
          message: true,
          visibility: true,
          createdAt: true,
        },
      }, prisma);

    return NextResponse.json(
      {
        ok: true,
        comment,
      },
      {
        status: 201,
      },
    );
  } catch (error: any) {
    const authError =
      governanceAuthErrorResponse(error);

    if (authError) {
      return authError;
    }
    return NextResponse.json(
      {
        ok: false,
        error: String(
          error?.message ||
            "Unable to add reviewer comment.",
        ),
      },
      {
        status: 500,
      },
    );
  }
}