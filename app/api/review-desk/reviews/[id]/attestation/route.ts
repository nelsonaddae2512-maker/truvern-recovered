import { NextResponse } from "next/server";
import { requireReviewerAccess } from "@/lib/auth/truvern-governance";
import prisma from "@/lib/prisma";
import { signGovernancePayload } from "@/lib/governance-signature";
import { findLatestReviewResponse } from "@/lib/repositories/review-response-repository";
import { findReviewAssignment } from "@/lib/repositories/review-assignment-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ id: string }>;
};

function safeStr(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function safeInt(value: unknown) {
  const parsed = Number(String(value ?? "").trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

export async function GET(_req: Request, ctx: RouteContext) {
  await requireReviewerAccess();
  const params = await ctx.params;
  const assignmentId = safeInt(params?.id);

  if (!assignmentId) {
    return NextResponse.json(
      { ok: false, error: "Invalid review assignment id." },
      { status: 400 },
    );
  }

  const assignment = await findReviewAssignment({
    where: { id: assignmentId },
    select: {
      id: true,
      organizationId: true,
      reviewRequest: {
        select: {
          vendor: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
    },
  });

  const latestResponse = assignment
    ? await findLatestReviewResponse(assignmentId)
    : null;

  const row =
    assignment && latestResponse
      ? {
          assignmentId: assignment.id,
          organizationId: assignment.organizationId,
          responseId: latestResponse.id,
          responses: latestResponse.responses,
          vendorId: assignment.reviewRequest?.vendor?.id ?? null,
          vendorName: assignment.reviewRequest?.vendor?.name ?? null,
        }
      : null;

  if (!row) {
    return NextResponse.json(
      { ok: false, error: "Review release not found." },
      { status: 404 },
    );
  }

    type GovernanceResponsesView = Record<string, any>;

    const rawResponses = row.responses && typeof row.responses === "object" ? row.responses : {};

    const responses: GovernanceResponsesView =
      rawResponses &&
      typeof rawResponses === "object" &&
      !Array.isArray(rawResponses)
        ? (rawResponses as GovernanceResponsesView)
        : {};

  const snapshot =
    responses.governanceReleaseSnapshot &&
    typeof responses.governanceReleaseSnapshot === "object"
      ? responses.governanceReleaseSnapshot
      : {};

  const seal =
    snapshot.governanceSeal && typeof snapshot.governanceSeal === "object"
      ? snapshot.governanceSeal
      : responses.governanceSeal || {};

  if (safeStr(responses.releaseState) !== "CONFIRMED") {
    return NextResponse.json(
      { ok: false, error: "Only confirmed releases can issue attestations." },
      { status: 409 },
    );
  }

  const checksum = safeStr(seal.checksum);

  if (!checksum) {
    return NextResponse.json(
      { ok: false, error: "Confirmed release is missing checksum." },
      { status: 409 },
    );
  }

  const attestation = {
    schema: "truvern.governance_attestation.v1",
    releaseId: `TRV-REL-${assignmentId}`,
    assignmentId,
    responseId: Number(row.responseId),
    organizationId: Number(row.organizationId),
    vendorId: row.vendorId ? Number(row.vendorId) : null,
    vendorName: safeStr(row.vendorName) || safeStr(snapshot.vendorName),
    releaseState: "CONFIRMED",
    decision: safeStr(snapshot.decision) || safeStr(responses.decision),
    residualRisk: safeStr(snapshot.riskLevel) || safeStr(responses.riskLevel),
    checksum,
    sealedAt: safeStr(seal.sealedAt) || safeStr(snapshot.releasedAt),
    manifestVersion: "TRV-ATTESTATION-1.0",
  };

  const signature = signGovernancePayload(attestation);

  return NextResponse.json(
    {
      ok: true,
      attestation,
      signature,
      verification: {
        checksum,
        verifier: `/api/review-desk/reviews/${assignmentId}/verify-seal`,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}

