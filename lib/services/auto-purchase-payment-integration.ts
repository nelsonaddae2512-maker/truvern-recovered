import "server-only";
import { acquireStripePaymentIdentityLock } from "@/lib/repositories/stripe-payment-identity-lock";
import { type PrismaClient } from "@prisma/client";
import {
  acquireOrganizationReviewCreditLock,
  type ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";
import { AUTO_PURCHASE_POLICY as policy } from "@/lib/services/auto-purchase-policy";
import {
  authorizeAutoPurchaseDispatch,
  requireConsentAuthority,
  type AutoPurchaseClaim,
} from "@/lib/services/auto-purchase-consent-claims";
import {
  confirmAutoPurchaseCredited,
  recordAutoPurchasePaymentOutcome,
} from "@/lib/services/auto-purchase-settlement-state";

// Construct the actor from authenticated server context. Neither a browser
// request nor a provider payload can supply this identity to the service.
type BillingActor = Readonly<{ organizationId: number; userId: string }>;

export type AutoPurchasePaymentRequest = Readonly<{
  organizationId: number;
  consentId: string;
  claimId: string;
  idempotencyKey: string;
  paymentMethodReference: string;
  policyVersion: string;
  packKey: string;
  credits: number;
  amountMinor: number;
  currency: string;
}>;

export type AutoPurchasePaymentObservation = AutoPurchasePaymentRequest & (
  | { status: "PAID"; paymentReference: string }
  | { status: "FAILED" | "UNKNOWN" | "CLOSED_UNCHARGED" }
);

export interface AutoPurchasePaymentProvider {
  // A trusted adapter must verify that the payment method belongs to this
  // tenant's billing account before attempting any charge. Idempotency must
  // survive transport failure and apply to the entire request binding.
  dispatch(request: AutoPurchasePaymentRequest): Promise<AutoPurchasePaymentObservation>;
  // Absence is inconclusive. CLOSED_UNCHARGED requires a definitive provider
  // fence that also prevents an earlier delayed dispatch from charging.
  lookup(request: AutoPurchasePaymentRequest): Promise<AutoPurchasePaymentObservation | null>;
}

type Binding = AutoPurchasePaymentRequest & Pick<AutoPurchaseClaim, "status" | "paidPaymentReference">;
type Result = { status: AutoPurchaseClaim["status"] } | { status: "BLOCKED" };

async function readBinding(tx: ReviewCreditTransaction, organizationId: number, claimId: string) {
  const [binding] = await tx.$queryRaw<Binding[]>`
    SELECT c."organizationId", c."consentId", c."claimId", c."idempotencyKey", c.status,
           c."paidPaymentReference", s."paymentMethodReference", s."policyVersion",
           s."packKey", s.credits, s."amountMinor", s.currency
    FROM public."TruvernAutoPurchaseClaim" c
    JOIN public."TruvernAutoPurchaseConsent" s USING ("organizationId", "consentId")
    WHERE c."organizationId" = ${organizationId} AND c."claimId" = ${claimId}::uuid
  `;
  if (!binding) throw new Error("AUTO_PURCHASE_CLAIM_NOT_FOUND");
  if (
    binding.idempotencyKey !== `truvern:auto-purchase:${claimId}` ||
    binding.policyVersion !== policy.version || binding.packKey !== policy.packKey ||
    binding.credits !== policy.credits || binding.amountMinor !== policy.amountMinor ||
    binding.currency !== policy.currency || !/^pm_[a-zA-Z0-9]{1,125}$/.test(binding.paymentMethodReference)
  ) {
    throw new Error("AUTO_PURCHASE_CLAIM_BINDING_CONFLICT");
  }
  return binding;
}

function paymentRequest(binding: Binding): AutoPurchasePaymentRequest {
  const { status, paidPaymentReference, ...request } = binding;
  return Object.freeze(request);
}

function assertBinding(
  expected: AutoPurchasePaymentRequest,
  actual: AutoPurchasePaymentRequest,
): void {
  for (const field of Object.keys(expected) as (keyof AutoPurchasePaymentRequest)[]) {
    if (actual?.[field] !== expected[field]) throw new Error("AUTO_PURCHASE_PAYMENT_BINDING_MISMATCH");
  }
}

function assertPaidReference(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^pi_[a-zA-Z0-9]{1,125}$/.test(value)) {
    throw new Error("INVALID_AUTO_PURCHASE_PAYMENT_REFERENCE");
  }
}

async function postVerifiedPurchase(
  tx: ReviewCreditTransaction,
  claim: Binding,
  paymentReference: string,
): Promise<Result> {
  assertPaidReference(paymentReference);
  await acquireStripePaymentIdentityLock(tx, paymentReference);

  if (claim.status === "PENDING" || claim.status === "UNKNOWN") {
    await recordAutoPurchasePaymentOutcome(tx, claim.organizationId, claim.claimId, {
      status: "PAID", paymentReference,
    });
  } else if (
    (claim.status !== "PAID" && claim.status !== "CREDITED") ||
    claim.paidPaymentReference !== paymentReference
  ) {
    throw new Error("AUTO_PURCHASE_PAYMENT_REFERENCE_CONFLICT");
  }

  const metadata = {
    source: "auto_purchase",
    autoPurchaseClaimId: claim.claimId,
    consentId: claim.consentId,
    paymentReference,
    policyVersion: claim.policyVersion,
    packKey: claim.packKey,
    packName: policy.packName,
    credits: claim.credits,
    amountMinor: claim.amountMinor,
    currency: claim.currency,
  };

  const [other] = await tx.$queryRaw<{ conflict: boolean }[]>`
    SELECT EXISTS (
      SELECT FROM public."TruvernCreditLedgerEntry"
      WHERE "eventKey" IS DISTINCT FROM ${claim.idempotencyKey}
        AND "entryType" = 'PURCHASE'
        AND ("metadataJson"->>'paymentReference' = ${paymentReference}
          OR "metadataJson"->>'stripePaymentIntentId' = ${paymentReference})
    ) AS conflict
  `;
  if (other.conflict) throw new Error("AUTO_PURCHASE_PAYMENT_ALREADY_POSTED");

  // Same accounting shape as the accepted checkout writer. This event key
  // belongs to the durable auto-purchase claim, independently of checkout.
  const existing = await tx.truvernCreditLedgerEntry.findUnique({
    where: { eventKey: claim.idempotencyKey },
  });
  if (!existing && claim.status !== "CREDITED") {
    await tx.truvernCreditLedgerEntry.create({
      data: {
        organizationId: claim.organizationId,
        eventKey: claim.idempotencyKey,
        entryType: "PURCHASE",
        fundingSource: "PREPAID_CREDITS",
        status: "POSTED",
        quantity: claim.credits,
        availableDelta: claim.credits,
        note: `Auto-purchase of the ${policy.packName} credit pack.`,
        metadataJson: metadata,
      },
    });
  } else if (existing) {
    const stored = existing.metadataJson;
    if (
      !stored || typeof stored !== "object" || Array.isArray(stored) ||
      Object.entries(metadata).some(([key, value]) => stored[key] !== value)
    ) {
      throw new Error("AUTO_PURCHASE_LEDGER_IDENTITY_CONFLICT");
    }
  }

  const confirmed = await confirmAutoPurchaseCredited(tx, claim.organizationId, claim.claimId);
  return { status: confirmed.status };
}

export function createAutoPurchasePaymentService(
  database: Pick<PrismaClient, "$transaction">,
  provider: AutoPurchasePaymentProvider,
) {
  function transact<T>(callback: (tx: ReviewCreditTransaction) => Promise<T>): Promise<T> {
    return database.$transaction(callback, { isolationLevel: "ReadCommitted" });
  }

  async function openClaim(tx: ReviewCreditTransaction, actor: BillingActor, claimId: string) {
    await acquireOrganizationReviewCreditLock(tx, actor.organizationId);
    await requireConsentAuthority(tx, actor.organizationId, actor);
    return readBinding(tx, actor.organizationId, claimId);
  }

  async function handleObservation(
    request: AutoPurchasePaymentRequest,
    observation: AutoPurchasePaymentObservation | null,
  ): Promise<Result> {
    return transact(async (tx) => {
      await acquireOrganizationReviewCreditLock(tx, request.organizationId);
      const claim = await readBinding(tx, request.organizationId, request.claimId);
      assertBinding(request, claim);
      if (observation !== null) assertBinding(request, observation);

      const status = observation?.status ?? "UNKNOWN";
      if (status === "PAID" && observation?.status === "PAID") {
        return postVerifiedPurchase(tx, claim, observation.paymentReference);
      }
      if (status !== "UNKNOWN" && status !== "FAILED" && status !== "CLOSED_UNCHARGED") {
        throw new Error("INVALID_AUTO_PURCHASE_PAYMENT_OUTCOME");
      }
      if (claim.status === "FAILED" || claim.status === "CREDITED" || claim.status === "PAID") {
        // Stale uncertain observations cannot undo definitive accounting.
        if (status !== "UNKNOWN" && claim.status !== "FAILED") {
          throw new Error("AUTO_PURCHASE_PAYMENT_REFERENCE_CONFLICT");
        }
        return { status: claim.status };
      }
      const updated = await recordAutoPurchasePaymentOutcome(tx, claim.organizationId, claim.claimId, {
        status: status === "UNKNOWN" ? "UNKNOWN" : "FAILED",
      });
      return { status: updated.status };
    });
  }

  return {
    async dispatch(actor: BillingActor, claimId: string): Promise<Result> {
      const request = await transact(async (tx) => {
        const claim = await openClaim(tx, actor, claimId);
        const authorization = await authorizeAutoPurchaseDispatch(tx, actor.organizationId, claimId);
        if (!authorization) return null;
        if (
          authorization.idempotencyKey !== claim.idempotencyKey ||
          authorization.paymentMethodReference !== claim.paymentMethodReference ||
          authorization.amountMinor !== claim.amountMinor || authorization.currency !== claim.currency
        ) {
          throw new Error("AUTO_PURCHASE_DISPATCH_BINDING_CONFLICT");
        }
        return paymentRequest(claim);
      });
      if (!request) return { status: "BLOCKED" };

      // The durable CLAIMED -> PENDING commit is the consent revocation and
      // dispatch boundary. A revocation after it blocks future authorizations.
      let observed: AutoPurchasePaymentObservation | null;
      try {
        observed = await provider.dispatch(request);
      } catch {
        // A transport error cannot establish that a charge failed.
        observed = null;
      }
      return handleObservation(request, observed);
    },

    async reconcile(actor: BillingActor, claimId: string): Promise<Result> {
      const claim = await transact((tx) => openClaim(tx, actor, claimId));
      if (claim.status === "CLAIMED" || claim.status === "CANCELLED") return { status: "BLOCKED" };

      const request = paymentRequest(claim);
      // Lookup is always outside the transaction and cannot initiate a charge.
      let observed: AutoPurchasePaymentObservation | null;
      try {
        observed = await provider.lookup(request);
      } catch {
        observed = null;
      }
      return handleObservation(request, observed);
    },
  };
}
