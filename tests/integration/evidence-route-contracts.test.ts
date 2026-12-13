import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { governanceForbidden, governanceUnauthorized } from "@/lib/auth/governance-auth-errors";
import { GET } from "@/app/api/truvern/framework-assessments/[id]/evidence/route";
import { POST as signedUpload } from "@/app/api/vendor-assessments/[id]/evidence/upload/route";
import { POST as linkUpload } from "@/app/api/vendor-framework-assessment/[token]/evidence/upload/route";

const f = vi.hoisted(() => ({
  transaction: vi.fn(), reviewer: vi.fn(), frameworkAccess: vi.fn(), vendorAccess: vi.fn(),
  assessment: vi.fn(), response: vi.fn(), remediation: vi.fn(), attestation: vi.fn(),
  updateResponse: vi.fn(), updateRemediation: vi.fn(), updateAttestation: vi.fn(),
  signUpload: vi.fn(), signDownload: vi.fn(), audit: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ default: { $transaction: f.transaction } }));
vi.mock("@/lib/auth/truvern-governance", () => ({
  requireReviewerAccess: f.reviewer, requireFrameworkAssessmentAccess: f.frameworkAccess,
  requireVendorAssessmentAccess: f.vendorAccess,
}));
vi.mock("@/lib/repositories/truvern-framework-assessment-repository", () => ({ findTruvernFrameworkAssessment: f.assessment }));
vi.mock("@/lib/repositories/truvern-assessment-response-repository", () => ({
  findFirstTruvernAssessmentResponse: f.response, updateTruvernAssessmentResponse: f.updateResponse,
}));
vi.mock("@/lib/repositories/truvern-remediation-request-repository", () => ({
  findFirstTruvernRemediationRequest: f.remediation, updateTruvernRemediationRequest: f.updateRemediation,
}));
vi.mock("@/lib/repositories/truvern-assessment-attestation-repository", () => ({
  findFirstTruvernAssessmentAttestation: f.attestation, updateTruvernAssessmentAttestation: f.updateAttestation,
}));
vi.mock("@/lib/governance/audit-log", () => ({ writeGovernanceAuditLog: f.audit }));
vi.mock("@/lib/storage/evidence-storage", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/storage/evidence-storage")>(),
  createEvidenceUploadUrl: f.signUpload, createEvidenceDownloadUrl: f.signDownload,
}));

const assessmentId = 17;
const organizationId = 3;
const vendorId = 4;
const linkedToken = "l".repeat(43);
const supersededToken = "o".repeat(43);
const defaults = { responseId: 21, filename: "report.pdf", contentType: "application/pdf", sizeBytes: 48 };
const assessment = { id: assessmentId, organizationId, vendorId, vendorToken: linkedToken,
  status: "VENDOR_IN_PROGRESS", submittedAt: null, releasedAt: null };
const vendor = { role: "VENDOR", userId: "test-vendor", organizationId, vendorId };
const reviewer = { role: "ADMIN", userId: "test-reviewer", organizationId, vendorId: null };
const tx = Object.freeze({ fixture: "transaction" });
const fakeUpload = { evidenceId: "evidence-21", key: "truvern/framework-assessments/17/responses/21/fixture-report.pdf",
  uploadUrl: "https://storage.invalid/fixture", method: "PUT", filename: "report.pdf",
  contentType: "application/pdf", sizeBytes: 48 };
const origin = "https://preview.invalid";
const evidencePath = "/api/truvern/framework-assessments/17/evidence";

function reviewerGet() {
  return GET(new Request(origin + evidencePath), { params: Promise.resolve({ id: "17" }) });
}
function post(handler: "signed" | "token", data: Record<string, unknown> = defaults, token = linkedToken) {
  const url = handler === "signed" ? "/api/vendor-assessments/17/evidence/upload" :
    "/api/vendor-framework-assessment/" + token + "/evidence/upload";
  const request = new Request(origin + url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  return handler === "signed" ? signedUpload(request, { params: Promise.resolve({ id: "17" }) }) :
    linkUpload(request, { params: Promise.resolve({ token }) });
}
function expectNoEffects() {
  for (const fn of [f.signUpload, f.signDownload, f.updateResponse, f.updateRemediation, f.updateAttestation, f.audit]) {
    expect(fn).not.toHaveBeenCalled();
  }
}
beforeEach(() => {
  vi.stubEnv("VERCEL_ENV", "preview");
  f.transaction.mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx));
  f.reviewer.mockResolvedValue(reviewer);
  f.frameworkAccess.mockResolvedValue({ actor: reviewer, assessment });
  f.vendorAccess.mockResolvedValue({ actor: vendor, assessment });
  f.assessment.mockImplementation(async (query: { where: { vendorToken?: string } }) =>
    query.where.vendorToken && query.where.vendorToken !== assessment.vendorToken ? null : assessment);
  f.response.mockResolvedValue({ evidence: null });
  f.remediation.mockResolvedValue({ metadata: null });
  f.attestation.mockResolvedValue({ evidence: null });
  f.signUpload.mockResolvedValue(fakeUpload);
});
afterEach(() => vi.unstubAllEnvs());

describe("evidence route contracts with deterministic authorization and persistence", () => {
  it("EVIDENCE-01 returns scoped evidence metadata to the authorized reviewer", async () => {
    f.assessment.mockResolvedValue({
      responses: [{
        id: 21, questionId: 30, question: { prompt: "Synthetic", control: { controlId: "A1", title: "Fixture" } },
        evidence: { files: [
          { ...fakeUpload },
          { ...fakeUpload, evidenceId: "other-assessment", key: "truvern/framework-assessments/18/responses/21/other.pdf" },
          { ...fakeUpload, evidenceId: "other-target", key: "truvern/framework-assessments/17/responses/22/other.pdf" },
        ] },
      }], findings: [], attestations: [],
    });
    const result = await reviewerGet();
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await result.json();
    expect(body).toMatchObject({ ok: true, assessmentId, count: 1, evidence: [
      { evidenceId: "evidence-21", scope: "response", controlId: "A1", downloadUrl: null },
    ] });
    expect(body.evidence[0]).not.toHaveProperty("uploadUrl");
    expect(f.assessment).toHaveBeenCalledWith(expect.objectContaining({ where: { id: assessmentId, organizationId, vendorId } }));
    expectNoEffects();
  });

  it("EVIDENCE-02 denies unauthenticated and non-reviewer callers before evidence lookup", async () => {
    f.reviewer.mockRejectedValueOnce(governanceUnauthorized()).mockRejectedValueOnce(governanceForbidden());
    expect((await reviewerGet()).status).toBe(401);
    expect((await reviewerGet()).status).toBe(403);
    expect(f.frameworkAccess).not.toHaveBeenCalled();
    expect(f.assessment).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("EVIDENCE-03 denies cross-tenant and mismatched assessment access", async () => {
    f.frameworkAccess.mockRejectedValueOnce(governanceForbidden())
      .mockResolvedValueOnce({ actor: { ...reviewer, organizationId: 99 }, assessment })
      .mockResolvedValueOnce({ actor: reviewer, assessment: { ...assessment, id: 99 } });
    for (let attempt = 0; attempt < 3; attempt++) expect((await reviewerGet()).status).toBe(403);
    expect(f.assessment).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("EVIDENCE-04 denies a signed upload without authentication", async () => {
    f.vendorAccess.mockRejectedValueOnce(governanceUnauthorized());
    expect((await post("signed")).status).toBe(401);
    expect(f.transaction).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("EVIDENCE-05 denies foreign vendor, tenant, assessment and evidence targets", async () => {
    for (const actor of [{ ...vendor, vendorId: 99 }, { ...vendor, organizationId: 99 }]) {
      f.vendorAccess.mockResolvedValueOnce({ actor, assessment });
      expect((await post("signed")).status).toBe(403);
    }
    f.assessment.mockResolvedValueOnce(null);
    expect((await post("signed")).status).toBe(404);
    f.response.mockResolvedValueOnce(null);
    expect((await post("signed")).status).toBe(404);
    f.remediation.mockResolvedValueOnce(null);
    expect((await post("signed", { ...defaults, responseId: null, remediationId: 52 })).status).toBe(404);
    f.attestation.mockResolvedValueOnce(null);
    expect((await post("signed", { ...defaults, responseId: null, attestationId: 53 })).status).toBe(404);
    expect((await post("signed", { ...defaults, remediationId: 52 })).status).toBe(400);
    expect(f.response).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 21, assessmentId } }), tx);
    expectNoEffects();
  });

  it("EVIDENCE-06 denies invalid, missing, removed, superseded and wrong-target links", async () => {
    expect((await post("token", defaults, "invalid")).status).toBe(404);
    expect((await post("token", defaults, "")).status).toBe(404);
    expect((await post("token", defaults, " " + linkedToken)).status).toBe(404);
    expect(f.assessment).not.toHaveBeenCalled();
    expect((await post("token", defaults, supersededToken)).status).toBe(404);
    f.assessment.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...assessment, vendorToken: supersededToken });
    expect((await post("token")).status).toBe(404);
    expect((await post("token")).status).toBe(404);
    f.response.mockResolvedValueOnce(null);
    expect((await post("token")).status).toBe(404);
    expect(f.response).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 21, assessmentId, assessment: { vendorToken: linkedToken, organizationId, vendorId } },
    }), tx);
    expectNoEffects();
  });

  it("EVIDENCE-07 denies writes on both routes for locked or submitted assessments", async () => {
    for (const handler of ["signed", "token"] as const) {
      for (const state of [
        { status: "SUBMITTED", submittedAt: null }, { status: "VENDOR_IN_PROGRESS", submittedAt: new Date(0) },
        { status: "CANCELLED" }, { status: "RELEASED" }, { status: "IN_REVIEW" },
      ]) {
        f.assessment.mockResolvedValueOnce({ ...assessment, ...state });
        expect((await post(handler)).status).toBe(409);
      }
    }
    expect(f.response).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("EVIDENCE-08 returns the explicit Preview denial for each eligible upload", async () => {
    for (const handler of ["signed", "token"] as const) {
      const result = await post(handler);
      expect(result.status).toBe(503);
      expect(await result.json()).toEqual({ ok: false, error: "TRUVERN_PREVIEW_STORAGE_DISABLED" });
    }
    expectNoEffects();
  });

  it("EVIDENCE-09 signs and persists only the authorized target outside Preview", async () => {
    vi.stubEnv("VERCEL_ENV", "development");
    f.response.mockResolvedValue({ evidence: { files: [{ evidenceId: "preserved" }] } });
    for (const handler of ["signed", "token"] as const) {
      const result = await post(handler);
      expect(result.status).toBe(200);
      expect(result.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await result.json()).toEqual({ ok: true, upload: fakeUpload });
    }
    expect(f.signUpload).toHaveBeenCalledTimes(2);
    expect(f.signUpload).toHaveBeenCalledWith({ assessmentId, ...defaults });
    expect(f.updateResponse).toHaveBeenCalledTimes(2);
    expect(f.updateResponse).toHaveBeenLastCalledWith({
      where: { id: 21, assessmentId, assessment: { vendorToken: linkedToken, organizationId, vendorId } },
      data: { evidence: { files: [
        { evidenceId: "preserved" }, expect.objectContaining({ evidenceId: fakeUpload.evidenceId, scope: "response" }),
      ] } },
    }, tx);
    const saved = f.updateResponse.mock.lastCall?.[0].data.evidence.files[1];
    expect(saved).not.toHaveProperty("uploadUrl");
    expect(f.updateRemediation).not.toHaveBeenCalled();
    expect(f.updateAttestation).not.toHaveBeenCalled();
    expect(f.audit).toHaveBeenCalledTimes(2);
  });
});
