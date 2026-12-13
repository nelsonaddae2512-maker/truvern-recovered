import "server-only";

import {
  insertCreditConsumptionLedgerEntry,
} from "@/lib/repositories/release-credit-repository";

import {
  readScopedReviewCreditEvent,
  type ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";

import {
  resolveLockedReviewCreditState,
} from "@/lib/services/review-credit-ledger-service";

export type ConsumeReservedReviewCreditsInput = {
  assignmentId: number;
  responseId: number;
  organizationId: number;
  reviewRequestId: number | null;
  vendorId: number;
  vendorName?: string | null;
  actorUserId: string;
  operation:
    | "CONFIRM_RELEASE"
    | "VERIFY_CONFIRMED";
};

export type CreditConsumptionResult = {
  consumed: boolean;
  alreadyConsumed: boolean;
  reservedCredits?: number;
  eventKey: string;
};

export async function consumeReservedReviewCredits(
  tx: ReviewCreditTransaction,
  input: ConsumeReservedReviewCreditsInput,
): Promise<CreditConsumptionResult> {
  if (
    !Number.isSafeInteger(input.responseId) ||
    input.responseId <= 0 ||
    input.responseId > 2147483647 ||
    typeof input.actorUserId !== "string" ||
    !input.actorUserId.trim()
  ) {
    throw new Error(
      "INVALID_RELEASE_CONSUMPTION_CONTEXT",
    );
  }

  if (
    input.operation !== "CONFIRM_RELEASE" &&
    input.operation !== "VERIFY_CONFIRMED"
  ) {
    throw new Error(
      "INVALID_RELEASE_CONSUMPTION_OPERATION",
    );
  }

  const scope = {
    organizationId: input.organizationId,
    assignmentId: input.assignmentId,
    reviewRequestId: input.reviewRequestId,
    vendorId: input.vendorId,
  };

  const { resolution } =
    await resolveLockedReviewCreditState(
      tx,
      scope,
    );

  const eventKey = resolution.keys.consumption;

  if (resolution.state === "CONSUMED") {
    const existing =
      await readScopedReviewCreditEvent(tx, {
        ...scope,
        eventKey,
        entryType: "CONSUMPTION",
      });

    if (!existing.found) {
      throw new Error(
        "REVIEW_CONSUMPTION_HISTORY_CONFLICT",
      );
    }

    return {
      consumed: false,
      alreadyConsumed: true,
      reservedCredits: 0,
      eventKey,
    };
  }

  if (input.operation === "VERIFY_CONFIRMED") {
    throw new Error(
      "CONFIRMED_REVIEW_CONSUMPTION_UNVERIFIED",
    );
  }

  if (resolution.state !== "RESERVED") {
    throw new Error(
      "REVIEW_RELEASE_RESERVATION_REQUIRED",
    );
  }

  const reservation =
    await readScopedReviewCreditEvent(tx, {
      ...scope,
      eventKey: resolution.keys.reservation,
      entryType: "RESERVATION",
    });

  if (!reservation.found) {
    throw new Error(
      "REVIEW_RELEASE_RESERVATION_CONFLICT",
    );
  }

  const existingConsumption =
    await readScopedReviewCreditEvent(tx, {
      ...scope,
      eventKey,
      entryType: "CONSUMPTION",
    });

  if (existingConsumption.found) {
    throw new Error(
      "REVIEW_CONSUMPTION_STATE_CONFLICT",
    );
  }

  await insertCreditConsumptionLedgerEntry(tx, {
    ...scope,
    eventKey,
    responseId: input.responseId,
    actorUserId: input.actorUserId,
    vendorName: input.vendorName ?? null,
  });

  const persisted =
    await readScopedReviewCreditEvent(tx, {
      ...scope,
      eventKey,
      entryType: "CONSUMPTION",
    });

  if (!persisted.found) {
    throw new Error(
      "REVIEW_CONSUMPTION_PERSISTENCE_UNVERIFIED",
    );
  }

  const after =
    await resolveLockedReviewCreditState(
      tx,
      scope,
    );

  if (
    after.resolution.state !== "CONSUMED" ||
    after.resolution.keys.consumption !== eventKey
  ) {
    throw new Error(
      "REVIEW_CONSUMPTION_FINAL_STATE_CONFLICT",
    );
  }

  return {
    consumed: true,
    alreadyConsumed: false,
    reservedCredits: 1,
    eventKey,
  };
}
