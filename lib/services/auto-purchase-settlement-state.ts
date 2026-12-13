import "server-only";
import {
  acquireOrganizationReviewCreditLock,
  type ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";
import { AUTO_PURCHASE_POLICY } from "@/lib/services/auto-purchase-policy";
import type { AutoPurchaseClaim } from "@/lib/services/auto-purchase-consent-claims";

type PaymentOutcome =
  | { status: "UNKNOWN" | "FAILED" }
  | { status: "PAID"; paymentReference: string };

// Internal interface for a future trusted payment outcome source.
// Unknown outcomes can only be reconciled to a definitive failure or payment.
export async function recordAutoPurchasePaymentOutcome(
  tx: ReviewCreditTransaction,
  organizationId: number,
  claimId: string,
  outcome: PaymentOutcome,
): Promise<AutoPurchaseClaim> {
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  const { status } = outcome;
  if (status !== "UNKNOWN" && status !== "FAILED" && status !== "PAID") {
    throw new Error("INVALID_AUTO_PURCHASE_PAYMENT_OUTCOME");
  }
  const paymentReference = status === "PAID" && "paymentReference" in outcome
    ? outcome.paymentReference : null;
  if (status === "PAID" && (
    typeof paymentReference !== "string" || !/^pi_[a-zA-Z0-9]{1,125}$/.test(paymentReference)
  )) {
    throw new Error("INVALID_AUTO_PURCHASE_PAYMENT_REFERENCE");
  }

  const [claim] = await tx.$queryRaw<AutoPurchaseClaim[]>`
    SELECT * FROM public."TruvernAutoPurchaseClaim"
    WHERE "organizationId" = ${organizationId} AND "claimId" = ${claimId}::uuid
    FOR UPDATE
  `;
  if (claim?.status === status && claim.paidPaymentReference === paymentReference) return claim;
  if (claim?.status !== "PENDING" && !(claim?.status === "UNKNOWN" && status !== "UNKNOWN")) {
    throw new Error("INVALID_AUTO_PURCHASE_PAYMENT_TRANSITION");
  }
  const [updated] = await tx.$queryRaw<AutoPurchaseClaim[]>`
    UPDATE public."TruvernAutoPurchaseClaim"
    SET status = ${status}, "paidPaymentReference" = ${paymentReference}, "updatedAt" = now()
    WHERE "organizationId" = ${organizationId} AND "claimId" = ${claimId}::uuid
    RETURNING *
  `;
  return updated;
}

// A future settlement writer can call this in the same locked transaction
// as its verified ledger post. This function never posts or changes credits.
export async function confirmAutoPurchaseCredited(
  tx: ReviewCreditTransaction,
  organizationId: number,
  claimId: string,
): Promise<AutoPurchaseClaim> {
  await acquireOrganizationReviewCreditLock(tx, organizationId);
  const [claim] = await tx.$queryRaw<AutoPurchaseClaim[]>`
    SELECT * FROM public."TruvernAutoPurchaseClaim"
    WHERE "organizationId" = ${organizationId} AND "claimId" = ${claimId}::uuid
    FOR UPDATE
  `;
  if (claim?.status !== "PAID" && claim?.status !== "CREDITED") {
    throw new Error("INVALID_AUTO_PURCHASE_CREDIT_TRANSITION");
  }

  const grant = await tx.truvernCreditLedgerEntry.findUnique({
    where: { eventKey: claim.idempotencyKey },
  });
  const credits = AUTO_PURCHASE_POLICY.credits;
  const metadata = grant?.metadataJson;
  if (
    !grant || grant.organizationId !== organizationId || grant.entryType !== "PURCHASE" ||
    grant.status !== "POSTED" || grant.fundingSource !== "PREPAID_CREDITS" ||
    grant.quantity !== credits || grant.availableDelta !== credits ||
    grant.reservedDelta !== 0 || grant.consumedDelta !== 0 ||
    grant.reviewAssignmentId !== null || grant.reviewRequestId !== null || grant.vendorId !== null ||
    !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
    metadata.autoPurchaseClaimId !== claimId ||
    metadata.paymentReference !== claim.paidPaymentReference
  ) {
    throw new Error("AUTO_PURCHASE_CREDIT_GRANT_MISMATCH");
  }

  if (claim.status === "CREDITED") return claim;
  const [updated] = await tx.$queryRaw<AutoPurchaseClaim[]>`
    UPDATE public."TruvernAutoPurchaseClaim" SET status = 'CREDITED', "updatedAt" = now()
    WHERE "organizationId" = ${organizationId} AND "claimId" = ${claimId}::uuid
    RETURNING *
  `;
  return updated;
}
