import "server-only";
import { randomUUID } from "node:crypto";
import {
  acquireOrganizationReviewCreditLock,
  getAvailableReviewCredits,
  type ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";
import {
  AUTO_PURCHASE_POLICY as policy,
  evaluateAutoPurchase,
  type AutoPurchaseConsent,
  type AutoPurchaseDecision,
} from "@/lib/services/auto-purchase-policy";

export type AutoPurchaseClaim = {
  claimId: string;
  organizationId: number;
  consentId: string;
  idempotencyKey: string;
  availableCredits: number;
  status: "CLAIMED" | "PENDING" | "UNKNOWN" | "FAILED" | "PAID" | "CREDITED" | "CANCELLED";
  paidPaymentReference: string | null;
};

type PersistedConsent = AutoPurchaseConsent & {
  enabled: boolean;
  threshold: number;
  revokedAt: Date | null;
  revokedByUserId: string | null;
};

// The authenticated caller supplies the server-resolved Clerk user ID.
// Consent input cannot select the actor. Current membership is checked in the DB.
type ConsentActor = Readonly<{ userId: string }>;
type ConsentInput = {
  organizationId: number;
  acceptedTerms: {
    policyVersion: string;
    packKey: string;
    credits: number;
    amountMinor: number;
    currency: string;
    threshold: number;
  };
  enabled: boolean;
  // Resolve this opaque Stripe PaymentMethod reference from the tenant's
  // trusted billing context before calling this internal service.
  paymentMethodReference: string;
};

export async function requireConsentAuthority(
  tx: ReviewCreditTransaction,
  organizationId: number,
  actor: ConsentActor,
): Promise<void> {
  const userId = actor?.userId;
  if (typeof userId !== "string" || !userId || userId.length > 512 || userId.trim() !== userId) {
    throw new Error("AUTO_PURCHASE_CONSENT_UNAUTHORIZED");
  }
  const authorized = await tx.$queryRaw<{ authorized: boolean }[]>`
    SELECT true AS authorized
    FROM public."OrgMembership" AS membership
    JOIN public."User" AS actor ON actor.id = membership."userId"
    WHERE membership."organizationId" = ${organizationId}
      AND actor."clerkId" = ${userId} AND membership.role IN ('OWNER', 'ADMIN')
    FOR SHARE OF membership, actor
  `;
  if (authorized.length !== 1) {
    throw new Error("AUTO_PURCHASE_CONSENT_UNAUTHORIZED");
  }
}

// Use an interactive Read Committed transaction. Acquire the credit lock
// before taking any other workflow lock in the calling transaction.
export async function createAutoPurchaseConsent(
  tx: ReviewCreditTransaction,
  actor: ConsentActor,
  input: ConsentInput,
): Promise<PersistedConsent> {
  const { organizationId, acceptedTerms, enabled, paymentMethodReference } = input;
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  await requireConsentAuthority(tx, organizationId, actor);

  if (
    acceptedTerms?.policyVersion !== policy.version ||
    acceptedTerms.packKey !== policy.packKey ||
    acceptedTerms.credits !== policy.credits ||
    acceptedTerms.amountMinor !== policy.amountMinor ||
    acceptedTerms.currency !== policy.currency ||
    acceptedTerms.threshold !== policy.threshold ||
    typeof enabled !== "boolean" ||
    typeof paymentMethodReference !== "string" ||
    !/^pm_[a-zA-Z0-9]{1,125}$/.test(paymentMethodReference)
  ) {
    throw new Error("INVALID_AUTO_PURCHASE_CONSENT");
  }

  const [consent] = await tx.$queryRaw<PersistedConsent[]>`
    INSERT INTO public."TruvernAutoPurchaseConsent" (
      "consentId", "organizationId", "authorizedByUserId", "policyVersion", "packKey",
      credits, "amountMinor", currency, threshold, "paymentMethodReference", enabled
    ) VALUES (
      ${randomUUID()}::uuid, ${organizationId}, ${actor.userId}, ${policy.version}, ${policy.packKey},
      ${policy.credits}, ${policy.amountMinor}, ${policy.currency}, ${policy.threshold},
      ${paymentMethodReference}, ${enabled}
    ) RETURNING *, false AS revoked
  `;
  return consent;
}

export async function revokeAutoPurchaseConsent(
  tx: ReviewCreditTransaction,
  actor: ConsentActor,
  organizationId: number,
  consentId: string,
): Promise<boolean> {
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  await requireConsentAuthority(tx, organizationId, actor);

  const revoked = await tx.$executeRaw`
    UPDATE public."TruvernAutoPurchaseConsent"
    SET active = false, "revokedAt" = now(), "revokedByUserId" = ${actor.userId}
    WHERE "organizationId" = ${organizationId} AND "consentId" = ${consentId}::uuid AND active
  `;
  if (revoked === 0) return false;

  await tx.$executeRaw`
    UPDATE public."TruvernAutoPurchaseClaim" SET status = 'CANCELLED', "updatedAt" = now()
    WHERE "organizationId" = ${organizationId} AND "consentId" = ${consentId}::uuid
      AND status = 'CLAIMED'
  `;
  return true;
}

async function readConsent(
  tx: ReviewCreditTransaction,
  organizationId: number,
  consentId: string,
): Promise<PersistedConsent | null> {
  const [consent] = await tx.$queryRaw<PersistedConsent[]>`
    SELECT *, ("revokedAt" IS NOT NULL) AS revoked FROM public."TruvernAutoPurchaseConsent"
    WHERE "organizationId" = ${organizationId} AND "consentId" = ${consentId}::uuid
  `;
  return consent ?? null;
}

type ClaimResult = { eligible: true; claim: AutoPurchaseClaim }
  | Extract<AutoPurchaseDecision, { eligible: false }>;

export async function initiateAutoPurchaseClaim(
  tx: ReviewCreditTransaction,
  organizationId: number,
  consentId: string,
): Promise<ClaimResult> {
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  const availableCredits = await getAvailableReviewCredits(tx, organizationId);
  const consent = await readConsent(tx, organizationId, consentId);
  const [state] = await tx.$queryRaw<{ pending: boolean; failed: boolean }[]>`
    SELECT
      EXISTS (
        SELECT FROM public."TruvernAutoPurchaseClaim"
        WHERE "organizationId" = ${organizationId}
          AND status IN ('CLAIMED', 'PENDING', 'UNKNOWN', 'PAID')
      ) AS pending,
      EXISTS (
        SELECT FROM public."TruvernAutoPurchaseClaim"
        WHERE "organizationId" = ${organizationId} AND "consentId" = ${consentId}::uuid
          AND status = 'FAILED'
      ) AS failed
  `;
  const decision = evaluateAutoPurchase({
    organizationId,
    availableCredits,
    enabled: consent?.enabled ?? true,
    pendingPurchase: state.pending,
    paymentFailureBlocked: state.failed,
    consent,
  });
  if (!decision.eligible) return decision;

  const claimId = randomUUID();
  const [claim] = await tx.$queryRaw<AutoPurchaseClaim[]>`
    INSERT INTO public."TruvernAutoPurchaseClaim" (
      "claimId", "organizationId", "consentId", "idempotencyKey", "availableCredits"
    ) VALUES (
      ${claimId}::uuid, ${organizationId}, ${decision.consentId}::uuid,
      ${`truvern:auto-purchase:${claimId}`}, ${availableCredits}
    ) RETURNING *
  `;
  return { eligible: true, claim };
}

// A future dispatcher must commit this authorization before using it once.
// If execution is interrupted, reconcile the PENDING claim before any further attempt.
export async function authorizeAutoPurchaseDispatch(
  tx: ReviewCreditTransaction,
  organizationId: number,
  claimId: string,
): Promise<Readonly<{
  claimId: string;
  idempotencyKey: string;
  paymentMethodReference: string;
  amountMinor: number;
  currency: string;
}> | null> {
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  const [claim] = await tx.$queryRaw<AutoPurchaseClaim[]>`
    SELECT * FROM public."TruvernAutoPurchaseClaim"
    WHERE "organizationId" = ${organizationId} AND "claimId" = ${claimId}::uuid AND status = 'CLAIMED'
  `;
  if (!claim) return null;

  const consent = await readConsent(tx, organizationId, claim.consentId);
  const decision = evaluateAutoPurchase({
    organizationId,
    availableCredits: await getAvailableReviewCredits(tx, organizationId),
    enabled: consent?.enabled ?? false,
    pendingPurchase: false,
    paymentFailureBlocked: false,
    consent,
  });
  if (!consent || !decision.eligible) return null;

  const changed = await tx.$executeRaw`
    UPDATE public."TruvernAutoPurchaseClaim" SET status = 'PENDING', "updatedAt" = now()
    WHERE "organizationId" = ${organizationId} AND "claimId" = ${claimId}::uuid AND status = 'CLAIMED'
  `;
  if (changed !== 1) throw new Error("AUTO_PURCHASE_DISPATCH_STATE_CONFLICT");

  return {
    claimId,
    idempotencyKey: claim.idempotencyKey,
    paymentMethodReference: consent.paymentMethodReference,
    amountMinor: decision.amountMinor,
    currency: decision.currency,
  };
}
