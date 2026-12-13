import { NextResponse } from "next/server";
import { governanceAuthErrorResponse, governanceForbidden } from "@/lib/auth/governance-auth-errors";
import { requireFrameworkAssessmentAccess, requireReviewerAccess } from "@/lib/auth/truvern-governance";
import { findTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { createEvidenceDownloadUrl } from "@/lib/storage/evidence-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function evidenceMetadata(value: unknown, prefix: string) {
  const files = Array.isArray(value) ? value :
    value && typeof value === "object" && "files" in value && Array.isArray(value.files) ? value.files : [];
  return files.flatMap((item: unknown) => {
    if (!item || typeof item !== "object" || !("evidenceId" in item) || !("filename" in item) || !("key" in item)) {
      return [];
    }
    const { evidenceId, filename, key } = item;
    if (typeof evidenceId !== "string" || typeof filename !== "string" || typeof key !== "string" ||
        !key.startsWith(prefix) || !/^[A-Za-z0-9_.()-][A-Za-z0-9_.()-]*$/.test(key.slice(prefix.length)) ||
        [".", ".."].includes(key.slice(prefix.length))) {
      return [];
    }
    return [{
      evidenceId, filename, key,
      contentType: "contentType" in item && typeof item.contentType === "string" ? item.contentType : undefined,
      sizeBytes: "sizeBytes" in item && typeof item.sizeBytes === "number" ? item.sizeBytes : null,
    }];
  });
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const reviewer = await requireReviewerAccess();
    const { id } = await params;
    const assessmentId = Number(id);
    if (!/^[1-9]\d*$/.test(id) || assessmentId > 2147483647) {
      return NextResponse.json({ ok: false, error: "Invalid assessment id." }, { status: 400 });
    }
    const { actor, assessment: authorized } = await requireFrameworkAssessmentAccess(assessmentId);
    if (actor.userId !== reviewer.userId || actor.role !== reviewer.role ||
        actor.organizationId !== reviewer.organizationId || authorized.id !== assessmentId) {
      throw governanceForbidden();
    }
    const assessment = await findTruvernFrameworkAssessment({
      where: { id: assessmentId, organizationId: authorized.organizationId, vendorId: authorized.vendorId },
      select: {
        responses: { select: { id: true, questionId: true, evidence: true,
          question: { select: { prompt: true, control: { select: { controlId: true, title: true } } } } },
          orderBy: { questionId: "asc" } },
        findings: { select: { id: true, title: true,
          remediations: { select: { id: true, metadata: true, status: true } } } },
        attestations: { select: { id: true, title: true, evidence: true, status: true } },
      },
    });
    if (!assessment) {
      return NextResponse.json({ ok: false, error: "Assessment not found." }, { status: 404 });
    }

    const prefix = "truvern/framework-assessments/" + assessmentId + "/";
    const files = [
      ...assessment.responses.flatMap(response =>
        evidenceMetadata(response.evidence, prefix + "responses/" + response.id + "/").map(file => ({
          ...file, scope: "response", responseId: response.id, questionId: response.questionId,
          prompt: response.question.prompt, controlId: response.question.control.controlId,
          controlTitle: response.question.control.title,
        }))),
      ...assessment.findings.flatMap(finding => finding.remediations.flatMap(remediation => {
        const metadata = remediation.metadata;
        const evidence = metadata && typeof metadata === "object" && "evidence" in metadata ? metadata.evidence : null;
        return evidenceMetadata(evidence, prefix + "remediation/" + remediation.id + "/").map(file => ({
          ...file, scope: "remediation", findingId: finding.id, findingTitle: finding.title,
          remediationId: remediation.id, remediationStatus: remediation.status,
        }));
      })),
      ...assessment.attestations.flatMap(attestation =>
        evidenceMetadata(attestation.evidence, prefix + "attestations/" + attestation.id + "/").map(file => ({
          ...file, scope: "attestation", attestationId: attestation.id, attestationTitle: attestation.title,
          attestationStatus: attestation.status,
        }))),
    ];
    const evidence = await Promise.all(files.map(async file => {
      const downloadUrl = process.env.VERCEL_ENV === "preview" ? null : await createEvidenceDownloadUrl(file.key);
      return { ...file, downloadUrl, downloadUrlExpiresInSeconds: downloadUrl ? 300 : null };
    }));
    return NextResponse.json({ ok: true, assessmentId, count: evidence.length, evidence }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return governanceAuthErrorResponse(error) ??
      NextResponse.json({ ok: false, error: "Failed to load framework assessment evidence." }, { status: 500 });
  }
}
