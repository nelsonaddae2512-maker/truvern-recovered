import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { normalizeVendorFrameworkAssessmentToken } from "@/lib/auth/vendor-framework-assessment-token";
import { writeGovernanceAuditLog } from "@/lib/governance/audit-log";
import { findTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { findFirstTruvernAssessmentResponse, updateTruvernAssessmentResponse } from "@/lib/repositories/truvern-assessment-response-repository";
import { createEvidenceUploadUrl, validateEvidenceUpload } from "@/lib/storage/evidence-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function id(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9]\d*$/.test(value))) return null;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 2147483647 ? number : null;
}
function failure(error: string, status: number) {
  return { ok: false as const, error, status };
}
const writableStates = new Set(["DRAFT", "SENT_TO_VENDOR", "VENDOR_IN_PROGRESS"]);

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    if (!token || normalizeVendorFrameworkAssessmentToken(token) !== token) {
      return NextResponse.json({ ok: false, error: "Assessment not found." }, { status: 404 });
    }

    const result = await prisma.$transaction(async tx => {
      // This is the same unique current-token lookup as the accepted framework link resolver.
      const assessment = await findTruvernFrameworkAssessment({
        where: { vendorToken: token },
        select: { id: true, organizationId: true, vendorId: true, vendorToken: true,
          submittedAt: true, releasedAt: true, status: true },
      }, tx);
      if (!assessment || assessment.vendorToken !== token || assessment.organizationId == null || assessment.vendorId == null) {
        return failure("Assessment not found.", 404);
      }
      if (assessment.submittedAt || assessment.releasedAt || !writableStates.has(assessment.status)) {
        return failure("Response evidence cannot be added after assessment submission or lock.", 409);
      }

      const body = await request.json().catch(() => null);
      const responseId = id(body?.responseId);
      if (!responseId || body?.remediationId != null || body?.attestationId != null) {
        return failure("A valid responseId is required.", 400);
      }
      const sizeBytes = body.sizeBytes == null ? null : id(body.sizeBytes);
      if (body.sizeBytes != null && sizeBytes === null) return failure("Invalid evidence size.", 400);
      const where = {
        id: responseId, assessmentId: assessment.id,
        assessment: { vendorToken: token, organizationId: assessment.organizationId, vendorId: assessment.vendorId },
      };
      const response = await findFirstTruvernAssessmentResponse({ where, select: { evidence: true } }, tx);
      if (!response) return failure("Response not found.", 404);
      if (process.env.VERCEL_ENV === "preview") return failure("TRUVERN_PREVIEW_STORAGE_DISABLED", 503);

      const input = { assessmentId: assessment.id, responseId, sizeBytes,
        filename: typeof body.filename === "string" ? body.filename : "",
        contentType: typeof body.contentType === "string" ? body.contentType : "",
      };
      try {
        validateEvidenceUpload(input);
      } catch (error) {
        return failure(error instanceof Error ? error.message : "Invalid evidence upload.", 400);
      }

      const upload = await createEvidenceUploadUrl(input);
      const current = response.evidence;
      const files = Array.isArray(current) ? current :
        current && typeof current === "object" && Array.isArray(current.files) ? current.files : [];
      await updateTruvernAssessmentResponse({ where, data: { evidence: { files: [...files, {
        evidenceId: upload.evidenceId, key: upload.key, filename: upload.filename,
        contentType: upload.contentType, sizeBytes: upload.sizeBytes,
        status: "PENDING_UPLOAD", scope: "response", createdAt: new Date().toISOString(),
      }] } } }, tx);
      return { ok: true as const, upload, assessment, responseId };
    }, { isolationLevel: "Serializable" });
    if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });

    await writeGovernanceAuditLog({
      organizationId: result.assessment.organizationId, entityType: "TruvernFrameworkAssessment", entityId: result.assessment.id,
      action: "FRAMEWORK_EVIDENCE_UPLOAD_URL_CREATED", message: "Vendor evidence upload URL was created.",
      metadata: { scope: "response", responseId: result.responseId, evidenceId: result.upload.evidenceId,
        key: result.upload.key, filename: result.upload.filename, source: "vendor-framework-assessment-token" },
    });
    return NextResponse.json({ ok: true, upload: result.upload }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ ok: false, error: "Failed to create evidence upload URL." }, { status: 500 });
  }
}
