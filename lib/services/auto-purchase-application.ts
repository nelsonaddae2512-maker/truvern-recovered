import "server-only";
import type Stripe from "stripe";
import prisma from "@/lib/prisma";
import { acquireOrganizationReviewCreditLock } from "@/lib/repositories/review-credit-ledger-repository";
import { createAutoPurchaseConsent, initiateAutoPurchaseClaim, requireConsentAuthority } from "@/lib/services/auto-purchase-consent-claims";
import { createAutoPurchasePaymentService } from "@/lib/services/auto-purchase-payment-integration";
import { AUTO_PURCHASE_POLICY as policy } from "@/lib/services/auto-purchase-policy";
import { AutoPurchaseBillingError, stripeAutoPurchaseProvider, verifyStripeAutoPurchaseSetup } from "@/lib/services/stripe-auto-purchase-provider";

type Actor = { organizationId: number; userId: string };

export const checkoutTerms = {
  policyVersion: policy.version, packKey: policy.packKey, credits: policy.credits,
  amountMinor: policy.amountMinor, currency: policy.currency, threshold: policy.threshold,
} as const;

export function autoPurchaseEnabled(): boolean {
  return process.env.TRUVERN_AUTO_PURCHASE_ENABLED === "1" && process.env.VERCEL_ENV !== "preview";
}

export async function finishAutoPurchaseSetup(stripe: Stripe, actor: Actor, sessionId: string) {
  const method = await verifyStripeAutoPurchaseSetup(stripe, actor.organizationId, actor.userId, sessionId);
  return prisma.$transaction(async (tx) => {
    await acquireOrganizationReviewCreditLock(tx, actor.organizationId);
    await requireConsentAuthority(tx, actor.organizationId, actor);
    const [existing] = await tx.$queryRaw<{ consentId: string; active: boolean; sameSetup: boolean }[]>`
      SELECT "consentId", active, ("stripeSetupSessionId" IS NOT DISTINCT FROM ${sessionId}) AS "sameSetup"
      FROM public."TruvernAutoPurchaseConsent"
      WHERE ("organizationId" = ${actor.organizationId} AND active)
         OR "stripeSetupSessionId" = ${sessionId}
      ORDER BY active DESC
      LIMIT 1
    `;
    if (existing) {
      if (existing.sameSetup && existing.active) return existing.consentId;
      throw new AutoPurchaseBillingError("An active or previously used auto-purchase authorization already exists.");
    }
    const consent = await createAutoPurchaseConsent(tx, actor, {
      organizationId: actor.organizationId, acceptedTerms: checkoutTerms,
      enabled: true, paymentMethodReference: method,
    });
    await tx.$executeRaw`
      UPDATE public."TruvernAutoPurchaseConsent" SET "stripeSetupSessionId" = ${sessionId}
      WHERE "organizationId" = ${actor.organizationId} AND "consentId" = ${consent.consentId}::uuid
    `;
    return consent.consentId;
  }, { isolationLevel: "ReadCommitted" });
}

type WorkerItem = Actor & {
  consentId: string;
  claimId: string | null;
  status: string | null;
  active: boolean;
};

export async function runAutoPurchaseWorker(stripe: Stripe) {
  const payment = createAutoPurchasePaymentService(prisma, stripeAutoPurchaseProvider(stripe));
  const items = await prisma.$queryRaw<WorkerItem[]>`
    SELECT s."organizationId", s."authorizedByUserId" AS "userId", s."consentId", s.active,
      c."claimId", c.status
    FROM public."TruvernAutoPurchaseConsent" s
    LEFT JOIN public."TruvernAutoPurchaseClaim" c
      ON c."consentId" = s."consentId" AND c."organizationId" = s."organizationId"
      AND c.status IN ('CLAIMED','PENDING','UNKNOWN','PAID')
    WHERE c."claimId" IS NOT NULL OR (s.active AND s.enabled)
    ORDER BY s."lastWorkerCheckAt" NULLS FIRST, s."createdAt", s."consentId"
    LIMIT 10
  `;
  const results = { checked: 0, credited: 0, unresolved: 0, errors: 0 };
  for (const item of items) {
    try {
      const claimId = await prisma.$transaction(async (tx) => {
        await acquireOrganizationReviewCreditLock(tx, item.organizationId);
        await tx.$executeRaw`
          UPDATE public."TruvernAutoPurchaseConsent" SET "lastWorkerCheckAt" = now()
          WHERE "organizationId" = ${item.organizationId} AND "consentId" = ${item.consentId}::uuid
        `;
        if (item.claimId) return item.claimId;
        await requireConsentAuthority(tx, item.organizationId, item);
        const decision = await initiateAutoPurchaseClaim(tx, item.organizationId, item.consentId);
        return decision.eligible ? decision.claim.claimId : null;
      }, { isolationLevel: "ReadCommitted" });

      results.checked++;
      if (!claimId) continue;
      const result = !item.claimId || (item.status === "CLAIMED" && item.active)
        ? await payment.dispatch(item, claimId)
        : await payment.reconcile(item, claimId);
      if (result.status === "CREDITED") results.credited++;
      if (result.status === "UNKNOWN" || result.status === "PENDING") results.unresolved++;
    } catch {
      // A failed check is never treated as a definitive provider outcome.
      results.errors++;
    }
  }
  return results;
}
