import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { governanceAuthErrorResponse, governanceForbidden } from "@/lib/auth/governance-auth-errors";
import { requireVendorAssessmentAccess } from "@/lib/auth/truvern-governance";
import { writeGovernanceAuditLog } from "@/lib/governance/audit-log";
import { findTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { findFirstTruvernAssessmentResponse, updateTruvernAssessmentResponse } from "@/lib/repositories/truvern-assessment-response-repository";
import { findFirstTruvernRemediationRequest, updateTruvernRemediationRequest } from "@/lib/repositories/truvern-remediation-request-repository";
import { findFirstTruvernAssessmentAttestation, updateTruvernAssessmentAttestation } from "@/lib/repositories/truvern-assessment-attestation-repository";
import { createEvidenceUploadUrl, validateEvidenceUpload } from "@/lib/storage/evidence-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function id(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9]\d*$/.test(value))) return null;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 2147483647 ? number : null;
}
function evidenceList(evidence: Prisma.JsonValue): Prisma.JsonValue[] {
  if (Array.isArray(evidence)) return evidence;
  if (evidence && typeof evidence === "object" && Array.isArray(evidence.files)) return evidence.files;
  return [];
}
function failure(error: string, status: number) {
  return { ok: false as const, error, status };
}
const writableStates = new Set(["DRAFT", "SENT_TO_VENDOR", "VENDOR_IN_PROGRESS"]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const assessmentId = id((await params).id);
    if (!assessmentId) return NextResponse.json({ ok: false, error: "Invalid assessment id." }, { status: 400 });
    const { actor, assessment: authorized } = await requireVendorAssessmentAccess(assessmentId);
    if (authorized.id !== assessmentId || authorized.organizationId == null || authorized.vendorId == null ||
        (actor.role !== "OPS" && (actor.role !== "VENDOR" || actor.organizationId !== authorized.organizationId ||
         actor.vendorId !== authorized.vendorId))) {
      throw governanceForbidden();
    }

    const body = await request.json().catch(() => null);
    const targets = ["responseId", "remediationId", "attestationId"] as const;
    const supplied = targets.filter(key => body?.[key] != null);
    const target = supplied[0];
    const targetId = id(body?.[target]);
    if (supplied.length !== 1 || !targetId) {
      return NextResponse.json({ ok: false, error: "Exactly one valid evidence target is required." }, { status: 400 });
    }
    const filename = typeof body.filename === "string" ? body.filename : "";
    const contentType = typeof body.contentType === "string" ? body.contentType : "";
    const sizeBytes = body.sizeBytes == null ? null : id(body.sizeBytes);
    if (body.sizeBytes != null && sizeBytes === null) {
      return NextResponse.json({ ok: false, error: "Invalid evidence size." }, { status: 400 });
    }
    const targetInput = { assessmentId, [target]: targetId, filename, contentType, sizeBytes };

    const result = await prisma.$transaction(async tx => {
      const assessment = await findTruvernFrameworkAssessment({
        where: { id: assessmentId, organizationId: authorized.organizationId, vendorId: authorized.vendorId },
        select: { status: true, submittedAt: true, releasedAt: true },
      }, tx);
      if (!assessment) return failure("Assessment not found.", 404);
      if (assessment.submittedAt || assessment.releasedAt || !writableStates.has(assessment.status)) {
        return failure("Response evidence cannot be added after assessment submission or lock.", 409);
      }

      const scope = target === "responseId" ? "response" : target === "remediationId" ? "remediation" : "attestation";
      const where = { id: targetId, assessmentId };
      const remediationWhere = { id: targetId, finding: { assessmentId } };
      const evidenceTarget = scope === "response"
        ? await findFirstTruvernAssessmentResponse({ where, select: { evidence: true } }, tx)
        : scope === "remediation"
          ? await findFirstTruvernRemediationRequest({ where: remediationWhere, select: { metadata: true } }, tx)
          : await findFirstTruvernAssessmentAttestation({ where, select: { evidence: true } }, tx);
      if (!evidenceTarget) return failure("Evidence target not found.", 404);
      if (process.env.VERCEL_ENV === "preview") {
        return failure("TRUVERN_PREVIEW_STORAGE_DISABLED", 503);
      }
      try {
        validateEvidenceUpload(targetInput);
      } catch (error) {
        return failure(error instanceof Error ? error.message : "Invalid evidence upload.", 400);
      }

      const upload = await createEvidenceUploadUrl(targetInput);
      const metadata = "metadata" in evidenceTarget && evidenceTarget.metadata &&
        typeof evidenceTarget.metadata === "object" && !Array.isArray(evidenceTarget.metadata) ? evidenceTarget.metadata : {};
      const current = "evidence" in evidenceTarget ? evidenceTarget.evidence : metadata.evidence ?? null;
      const evidence = { files: [...evidenceList(current), {
        evidenceId: upload.evidenceId, key: upload.key, filename: upload.filename,
        contentType: upload.contentType, sizeBytes: upload.sizeBytes,
        status: "PENDING_UPLOAD", scope, createdAt: new Date().toISOString(),
      }] };
      if (scope === "response") {
        await updateTruvernAssessmentResponse({ where, data: { evidence } }, tx);
      } else if (scope === "remediation") {
        await updateTruvernRemediationRequest({ where: remediationWhere, data: { metadata: { ...metadata, evidence } } }, tx);
      } else {
        await updateTruvernAssessmentAttestation({ where, data: { evidence } }, tx);
      }
      return { ok: true as const, upload, scope };
    }, { isolationLevel: "Serializable" });

    if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    await writeGovernanceAuditLog({
      organizationId: authorized.organizationId, entityType: "TruvernFrameworkAssessment", entityId: assessmentId,
      action: "FRAMEWORK_EVIDENCE_UPLOAD_URL_CREATED", message: "Vendor evidence upload URL was created.",
      metadata: { scope: result.scope, [target]: targetId, evidenceId: result.upload.evidenceId,
        key: result.upload.key, filename: result.upload.filename },
    });
    return NextResponse.json({ ok: true, upload: result.upload }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return governanceAuthErrorResponse(error) ??
      NextResponse.json({ ok: false, error: "Failed to create evidence upload URL." }, { status: 500 });
  }
}
