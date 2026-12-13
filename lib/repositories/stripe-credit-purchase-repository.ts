import prisma from "@/lib/prisma";
import { acquireStripePaymentIdentityLock } from "@/lib/repositories/stripe-payment-identity-lock";
import {
  acquireOrganizationReviewCreditLock,
} from "@/lib/repositories/review-credit-ledger-repository";

import type { ReviewCreditTransaction } from "@/lib/repositories/review-credit-ledger-repository";

export class StripeCheckoutPostingConflict extends Error {}

const verifiedFields = ["userId", "stripePriceId", "amountMinor", "currency"] as const;

async function requireVerifiedCheckoutOwnership(
  tx: ReviewCreditTransaction,
  input: { organizationId: number; userId: string; eventKey: string },
  paymentIntentId: string,
) {
  const members = await tx.$queryRaw<{ id: number }[]>`
    SELECT organization.id
    FROM public."Organization" organization
    JOIN public."OrgMembership" membership ON membership."organizationId" = organization.id
    JOIN public."User" purchaser ON purchaser.id = membership."userId"
    WHERE organization.id = ${input.organizationId} AND purchaser."clerkId" = ${input.userId}
      AND membership.role IN ('OWNER', 'ADMIN', 'ANALYST', 'VIEWER')
    FOR SHARE OF organization, membership, purchaser
  `;
  if (members.length !== 1) throw new StripeCheckoutPostingConflict("CHECKOUT_PURCHASER_SCOPE_CONFLICT");

  // The payment lock follows the organization credit lock. It serializes the
  // same Stripe identity even when competing sessions name different tenants.
  await acquireStripePaymentIdentityLock(tx, paymentIntentId);
  const [other] = await tx.$queryRaw<{ used: boolean }[]>`
    SELECT EXISTS (
      SELECT FROM public."TruvernCreditLedgerEntry"
      WHERE "entryType" = 'PURCHASE' AND "eventKey" IS DISTINCT FROM ${input.eventKey}
      AND ("metadataJson"->>'stripePaymentIntentId' = ${paymentIntentId}
        OR "metadataJson"->>'paymentReference' = ${paymentIntentId})
    ) AS used
  `;
  if (other.used) throw new StripeCheckoutPostingConflict("STRIPE_PAYMENT_ALREADY_POSTED");
}

export type StripeCreditEventCountRow = {
  count: number;
};

export async function countStripeCreditEntriesByEventKey(
  eventKey: string,
): Promise<StripeCreditEventCountRow[]> {
  return prisma.$queryRaw<StripeCreditEventCountRow[]>`
    select count(*)::int as count
    from "TruvernCreditLedgerEntry"
    where "eventKey" = ${eventKey}
  `;
}

export async function insertStripeCreditPurchase(input: {
  organizationId: number;
  userId: string;
  eventKey: string;
  credits: number;
  note: string;
  metadataJson: string;
  verifiedCheckout?: true;
}) {
  return prisma.$transaction(
    async (tx) => {
      await acquireOrganizationReviewCreditLock(
        tx,
        input.organizationId,
      );

      if (
        !Number.isSafeInteger(input.credits) ||
        input.credits <= 0 ||
        input.credits > 2147483647 ||
        typeof input.eventKey !== "string" ||
        input.eventKey.trim().length === 0
      ) {
        throw new Error("INVALID_STRIPE_CREDIT_PURCHASE");
      }

      const rawMetadata: unknown = JSON.parse(input.metadataJson);
      const expectedMetadata = readStripePurchaseIdentity(rawMetadata, input.eventKey, input.credits);
      const checkoutMetadata = input.verifiedCheckout ? readVerifiedFields(rawMetadata, input.userId) : null;
      if (checkoutMetadata) {
        if (!expectedMetadata.stripePaymentIntentId) {
          throw new StripeCheckoutPostingConflict("VERIFIED_PAYMENT_INTENT_REQUIRED");
        }
        await requireVerifiedCheckoutOwnership(tx, input, expectedMetadata.stripePaymentIntentId);
      }

      const inserted = await tx.$executeRaw`
    insert into "TruvernCreditLedgerEntry" (
      "organizationId",
      "reviewAssignmentId",
      "eventKey",
      "entryType",
      "fundingSource",
      status,
      "availableDelta",
      "reservedDelta",
      "consumedDelta",
      quantity,
      note,
      "metadataJson",
      "createdAt"
    )
    values (
      ${input.organizationId},
      null,
      ${input.eventKey},
      'PURCHASE'::text,
      'PREPAID_CREDITS'::text,
      'POSTED'::text,
      ${input.credits},
      0,
      0,
      ${input.credits},
      ${input.note},
      ${input.metadataJson}::jsonb,
      now()
    )
    on conflict ("eventKey") do nothing
  `;

      if (inserted !== 0 && inserted !== 1) {
        throw new Error("STRIPE_CREDIT_INSERT_COUNT_CONFLICT");
      }

      const persisted = await tx.truvernCreditLedgerEntry.findUnique({
        where: {
          eventKey: input.eventKey,
        },
        select: {
          id: true,
          eventKey: true,
          organizationId: true,
          reviewAssignmentId: true,
          reviewRequestId: true,
          vendorId: true,
          entryType: true,
          fundingSource: true,
          status: true,
          quantity: true,
          availableDelta: true,
          reservedDelta: true,
          consumedDelta: true,
          metadataJson: true,
        },
      });

      if (
        !persisted ||
        !Number.isSafeInteger(persisted.id) ||
        persisted.id <= 0 ||
        persisted.eventKey !== input.eventKey ||
        persisted.organizationId !== input.organizationId ||
        persisted.reviewAssignmentId !== null ||
        persisted.reviewRequestId !== null ||
        persisted.vendorId !== null ||
        persisted.entryType !== "PURCHASE" ||
        persisted.fundingSource !== "PREPAID_CREDITS" ||
        persisted.status !== "POSTED" ||
        persisted.quantity !== input.credits ||
        persisted.availableDelta !== input.credits ||
        persisted.reservedDelta !== 0 ||
        persisted.consumedDelta !== 0
      ) {
        if (checkoutMetadata) throw new StripeCheckoutPostingConflict("STRIPE_CREDIT_EVENT_IDENTITY_CONFLICT");
        throw new Error("STRIPE_CREDIT_EVENT_IDENTITY_CONFLICT");
      }

      const actualMetadata = readStripePurchaseIdentity(
        persisted.metadataJson,
        input.eventKey,
        input.credits,
      );

      if (
        actualMetadata.stripeSessionId !==
          expectedMetadata.stripeSessionId ||
        actualMetadata.stripePaymentIntentId !==
          expectedMetadata.stripePaymentIntentId ||
        actualMetadata.packKey !== expectedMetadata.packKey ||
        actualMetadata.packName !== expectedMetadata.packName
      ) {
        if (checkoutMetadata) throw new StripeCheckoutPostingConflict("STRIPE_CREDIT_PAYMENT_IDENTITY_CONFLICT");
        throw new Error("STRIPE_CREDIT_PAYMENT_IDENTITY_CONFLICT");
      }

      if (checkoutMetadata) {
        const stored = persisted.metadataJson;
        if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
          throw new StripeCheckoutPostingConflict("STRIPE_VERIFIED_CHECKOUT_METADATA_CONFLICT");
        }
        // Older events had only the core checkout identity. Full verification
        // still precedes a legacy replay, which never inserts a second row.
        const hasVerifiedFields = verifiedFields.some((field) => Object.hasOwn(stored, field));
        if ((inserted === 1 || hasVerifiedFields) &&
            verifiedFields.some((field) => stored[field] !== checkoutMetadata[field])) {
          throw new StripeCheckoutPostingConflict("STRIPE_VERIFIED_CHECKOUT_METADATA_CONFLICT");
        }
      }

      return inserted;
    },
    { isolationLevel: "ReadCommitted" },
  );
}

function readStripePurchaseIdentity(
  value: unknown,
  eventKey: string,
  credits: number,
) {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new Error("INVALID_STRIPE_PURCHASE_METADATA");
  }

  const metadata = value as Record<string, unknown>;

  const sessionId = metadata.stripeSessionId;
  const paymentIntentId = metadata.stripePaymentIntentId;
  const packKey = metadata.packKey;
  const packName = metadata.packName;

  if (
    metadata.source !== "stripe_checkout" ||
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.trim() !== sessionId ||
    eventKey !== `stripe:checkout:${sessionId}` ||
    metadata.credits !== credits ||
    !Number.isSafeInteger(credits) ||
    credits <= 0
  ) {
    throw new Error("INVALID_STRIPE_PURCHASE_METADATA");
  }

  function nullableIdentity(
    input: unknown,
  ): string | null {
    if (input === null) {
      return null;
    }

    if (
      typeof input !== "string" ||
      input.length === 0 ||
      input.trim() !== input
    ) {
      throw new Error("INVALID_STRIPE_PURCHASE_METADATA");
    }

    return input;
  }

  return {
    stripeSessionId: sessionId,
    stripePaymentIntentId: nullableIdentity(paymentIntentId),
    packKey: nullableIdentity(packKey),
    packName: nullableIdentity(packName),
  };
}

function readVerifiedFields(value: unknown, userId: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new StripeCheckoutPostingConflict("INVALID_VERIFIED_CHECKOUT_METADATA");
  }
  const data = value as Record<string, unknown>;
  if (
    data.userId !== userId || typeof data.stripePriceId !== "string" || !/^price_[A-Za-z0-9_]+$/.test(data.stripePriceId) ||
    typeof data.amountMinor !== "number" || !Number.isSafeInteger(data.amountMinor) || data.amountMinor <= 0 ||
    typeof data.currency !== "string" || !/^[a-z]{3}$/.test(data.currency)
  ) throw new StripeCheckoutPostingConflict("INVALID_VERIFIED_CHECKOUT_METADATA");
  return { userId, stripePriceId: data.stripePriceId, amountMinor: data.amountMinor, currency: data.currency };
}