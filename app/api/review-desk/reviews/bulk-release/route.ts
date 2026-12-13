import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import prisma from "@/lib/prisma";
import { logActivityEvent } from "@/lib/activity-log";
import { readGovernanceReleaseGateCounts } from "@/lib/repositories/governance-release-gate-repository";
import { requireGovernanceCapability, requireReviewerAccess } from "@/lib/auth/truvern-governance";
import {
  isCancelledReviewState,
  lockReviewReleaseLifecycle,
  readReleaseRequestState,
} from "@/lib/services/release/review-release-lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

function upper(value: unknown): string {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

function assignmentIds(input: unknown): number[] {
  if (!Array.isArray(input)) return [];
  const ids = new Set<number>();
  for (const value of input) {
    const id = typeof value === "string" && /^[0-9]+$/.test(value.trim())
      ? Number(value.trim())
      : value;
    if (typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 2147483647) {
      ids.add(id);
      if (ids.size === 100) break;
    }
  }
  return [...ids];
}

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let actor;
  try {
    actor = await requireReviewerAccess();
    requireGovernanceCapability(actor, "report.release");
    if (actor.userId !== userId) throw new Error("Release authority changed");
  } catch {
    return NextResponse.json({ ok: false, error: "Release authority required" }, { status: 403 });
  }

  const ids = assignmentIds((await req.json().catch(() => null))?.assignmentIds);
  if (!ids.length) {
    return NextResponse.json({ ok: false, error: "No review assignments selected." }, { status: 400 });
  }
  const candidates = await prisma.reviewAssignment.findMany({
    where: {
      id: { in: ids },
      ...(actor.role === "OPS" ? {} : { organizationId: actor.organizationId ?? -1 }),
    },
    select: { id: true, organizationId: true },
    orderBy: { id: "asc" },
  });

  const counts = {
    released: 0, skippedAlreadyReleased: 0, skippedNotCompleted: 0,
    skippedBlocked: 0, skippedNoOutcome: ids.length - candidates.length,
  };

  for (const candidate of candidates) {
    const outcome = await prisma.$transaction(async (tx) => {
      await lockReviewReleaseLifecycle(tx, candidate.organizationId, candidate.id);
      const assignment = await tx.reviewAssignment.findUnique({
        where: { id: candidate.id },
        select: { id: true, organizationId: true, vendorId: true, reviewRequestId: true, status: true,
          reviewRequest: { select: { vendor: { select: { name: true } } } } },
      });
      if (!assignment || assignment.organizationId !== candidate.organizationId) return "skippedNoOutcome";
      if (isCancelledReviewState(assignment.status) || await readReleaseRequestState(tx, assignment) !== "OPEN") {
        return "skippedBlocked";
      }

      const response = await tx.reviewResponse.findFirst({
        where: { reviewAssignmentId: assignment.id },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      });
      if (!response) return "skippedNoOutcome";
      if (response.organizationId !== assignment.organizationId || response.reviewRequestId !== assignment.reviewRequestId) {
        return "skippedBlocked";
      }

      const payload = response.responses;
      const fields = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
      const intent = upper(fields.intent);
      const releaseState = upper(fields.releaseState);
      if (isCancelledReviewState(releaseState)) return "skippedBlocked";
      if (releaseState === "RELEASED" || releaseState === "CONFIRMED" || intent === "RELEASE") {
        return "skippedAlreadyReleased";
      }
      if (intent !== "COMPLETE" && releaseState !== "COMPLETED" && releaseState !== "READY_FOR_RELEASE") {
        return "skippedNotCompleted";
      }

      const [gate] = await readGovernanceReleaseGateCounts(assignment.id, tx);
      if (
        fields.releaseBlocked === true || releaseState === "BLOCKED" ||
        Number(gate.blockedPackages) !== 0 || Number(gate.readyPackages) !== Number(gate.totalPackages)
      ) return "skippedBlocked";

      const now = new Date();
      await tx.reviewResponse.update({
        where: { id: response.id },
        data: {
          responses: { ...fields, intent: "RELEASE", releaseState: "RELEASED",
            releasedAt: typeof fields.releasedAt === "string" && fields.releasedAt ? fields.releasedAt : now.toISOString(),
            bulkReleasedAt: now.toISOString(), bulkReleasedBy: userId },
          submittedAt: response.submittedAt ?? now,
          updatedAt: now,
        },
      });
      await tx.reviewAssignment.update({ where: { id: assignment.id }, data: { updatedAt: now } });
      return { assignment, responseId: response.id, now };
    }, { isolationLevel: "ReadCommitted" });

    if (typeof outcome === "string") {
      counts[outcome]++;
      continue;
    }
    const { assignment, responseId, now } = outcome;
    await logActivityEvent({
      organizationId: assignment.organizationId,
      vendorId: assignment.vendorId,
      type: "REVIEW_BULK_RELEASED",
      title: `Review released - ${assignment.reviewRequest?.vendor?.name || `Assignment #${assignment.id}`}`,
      description: "A completed review was released through the Governance Ops bulk release workflow.",
      metadata: { assignmentId: assignment.id, responseId, releaseState: "RELEASED",
        releasedAt: now.toISOString(), bulkReleased: true, actorUserId: userId },
      actor: { userId: null, name: actor.role, email: null },
    });
    counts.released++;
  }

  return NextResponse.json({ ok: true, ...counts });
}
