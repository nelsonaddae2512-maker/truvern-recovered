import {
  acquireOrganizationReviewCreditLock,
  getAvailableReviewCredits,
  getReviewCreditBalance,
  insertReviewCreditReservation,
  insertReviewCreditReversal,
  readCompleteReviewCreditHistory,
  readScopedReviewCreditEvent,
  type ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";

import {
  resolveReviewCreditReservationCycle,
} from "@/lib/services/review-credit-reservation-cycle";

export type {
  ReviewCreditBalance,
  ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";

export {
  getAvailableReviewCredits,
  getReviewCreditBalance,
  reviewCreditEventExists,
} from "@/lib/repositories/review-credit-ledger-repository";

export type ReviewCreditContext = {
  organizationId: number;
  assignmentId: number;
  reviewRequestId: number | null;
  vendorId: number;
};

export type ReviewCreditReservationInput =
  ReviewCreditContext & {
    actorUserId: string | null;
    cost: number;
    source?: string;
    eventKey?: string;
    note?: string;
    metadata?: Record<string, unknown>;
  };

export type ReviewCreditReservationResult =
  | {
      ok: true;
      eventKey: string;
      reservedCredits: number;
      reused: boolean;
      availableCredits: number;
    }
  | {
      ok: false;
      eventKey: string;
      requiredCredits: number;
      availableCredits: number;
    };

export type ReviewCreditReversalInput =
  ReviewCreditContext & {
    actorUserId: string | null;
    source: string;
    reason?: string | null;
    assessmentRunId?: number | null;
    eventKey?: string;
    note?: string;
    metadata?: Record<string, unknown>;
  };

export type ReviewCreditReversalResult = {
  eventKey: string;
  reversedCredits: number;
  reservedCredits: number;
  consumedCredits: number;
  reused: boolean;
};

function requireReviewCreditCost(
  value: unknown,
): number {
  if (value !== undefined && value !== 1) {
    throw new Error("INVALID_REVIEW_CREDIT_COST");
  }

  return 1;
}

function assertReviewCreditBalance(
  balance: {
    reservedCredits: number;
    consumedCredits: number;
  },
): void {
  if (
    !Number.isSafeInteger(balance.reservedCredits) ||
    !Number.isSafeInteger(balance.consumedCredits) ||
    balance.reservedCredits < 0 ||
    balance.consumedCredits < 0 ||
    balance.reservedCredits > 1 ||
    balance.consumedCredits > 1 ||
    balance.reservedCredits + balance.consumedCredits > 1
  ) {
    throw new Error("INCONSISTENT_REVIEW_CREDIT_BALANCE");
  }
}

/*
 * Internal transactional accounting boundary.
 *
 * Workflow authorization and assignment identity must
 * already be established by the calling transaction.
 *
 * The caller must acquire the organization lock before
 * any workflow lock. Reacquisition here is transaction
 * scoped and does not replace caller lock ordering.
 */
export async function resolveLockedReviewCreditState(
  tx: ReviewCreditTransaction,
  input: ReviewCreditContext,
) {
  await acquireOrganizationReviewCreditLock(
    tx,
    input.organizationId,
  );

  const history = await readCompleteReviewCreditHistory(
    tx,
    input.assignmentId,
  );

  const resolution = resolveReviewCreditReservationCycle(
    input,
    history,
  );

  const balance = await getReviewCreditBalance(
    tx,
    {
      organizationId: input.organizationId,
      assignmentId: input.assignmentId,
    },
  );

  assertReviewCreditBalance(balance);

  const expectedReserved =
    resolution.state === "RESERVED" ? 1 : 0;

  const expectedConsumed =
    resolution.state === "CONSUMED" ? 1 : 0;

  if (
    balance.reservedCredits !== expectedReserved ||
    balance.consumedCredits !== expectedConsumed
  ) {
    throw new Error("REVIEW_CREDIT_HISTORY_BALANCE_CONFLICT");
  }

  return {
    history,
    resolution,
    balance,
  };
}

export async function reserveReviewCredits(
  tx: ReviewCreditTransaction,
  input: ReviewCreditReservationInput,
): Promise<ReviewCreditReservationResult> {
  const cost = requireReviewCreditCost(input.cost);

  const { resolution, balance } =
    await resolveLockedReviewCreditState(
      tx,
      input,
    );

  const eventKey = resolution.keys.reservation;

  if (
    input.eventKey !== undefined &&
    input.eventKey !== eventKey
  ) {
    throw new Error("REVIEW_CREDIT_RESERVATION_KEY_CONFLICT");
  }

  if (resolution.state === "CONSUMED") {
    throw new Error("REVIEW_CREDIT_ALREADY_CONSUMED");
  }

  const existing = await readScopedReviewCreditEvent(
    tx,
    {
      organizationId: input.organizationId,
      assignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey,
      entryType: "RESERVATION",
    },
  );

  const availableCredits =
    await getAvailableReviewCredits(
      tx,
      input.organizationId,
    );

  if (
    !Number.isSafeInteger(availableCredits) ||
    availableCredits < 0
  ) {
    throw new Error("INCONSISTENT_AVAILABLE_REVIEW_CREDITS");
  }

  if (resolution.state === "RESERVED") {
    if (!existing.found) {
      throw new Error("REVIEW_CREDIT_RESERVATION_EVENT_MISSING");
    }

    return {
      ok: true,
      eventKey,
      reservedCredits: balance.reservedCredits,
      reused: true,
      availableCredits,
    };
  }

  if (existing.found) {
    throw new Error("REVIEW_CREDIT_RESERVATION_EVENT_CONFLICT");
  }

  if (availableCredits < cost) {
    return {
      ok: false,
      eventKey,
      requiredCredits: cost,
      availableCredits,
    };
  }

  const reservationNote =
    input.note ??
    `Reserved ${cost} Truvern credit${
      cost === 1 ? "" : "s"
    } for expert review.`;

  const reservationMetadata = JSON.stringify({
    ...input.metadata,
    source:
      input.source ??
      "review_assignment_route_to_truvern",
    actorUserId: input.actorUserId,
    assignmentId: input.assignmentId,
    vendorId: input.vendorId,
    reviewRequestId:
      input.reviewRequestId,
    creditCost: cost,
  });

  await insertReviewCreditReservation(tx, {
    organizationId: input.organizationId,
    assignmentId: input.assignmentId,
    reviewRequestId: input.reviewRequestId,
    vendorId: input.vendorId,
    eventKey,
    quantity: cost,
    note: reservationNote,
    metadataJson: reservationMetadata,
  });

  return {
    ok: true,
    eventKey,
    reservedCredits: cost,
    reused: false,
    availableCredits,
  };
}

export async function reverseReviewCredits(
  tx: ReviewCreditTransaction,
  input: ReviewCreditReversalInput,
): Promise<ReviewCreditReversalResult> {
  const { history, resolution, balance } =
    await resolveLockedReviewCreditState(
      tx,
      input,
    );

  /*
   * An explicit historical reversal key may represent
   * a retry after a newer reservation was established.
   * Validate that event, but never reverse the new cycle.
   */
  if (input.eventKey !== undefined) {
    const previous = history.find(
      (row) =>
        row.eventKey === input.eventKey &&
        row.entryType === "REVERSAL",
    );

    if (previous) {
      const existing = await readScopedReviewCreditEvent(
        tx,
        {
          organizationId: input.organizationId,
          assignmentId: input.assignmentId,
          reviewRequestId: input.reviewRequestId,
          vendorId: input.vendorId,
          eventKey: input.eventKey,
          entryType: "REVERSAL",
        },
      );

      if (!existing.found || existing.entryId !== previous.id) {
        throw new Error("REVIEW_CREDIT_REVERSAL_EVENT_CONFLICT");
      }

      return {
        eventKey: input.eventKey,
        reversedCredits: 0,
        reservedCredits: balance.reservedCredits,
        consumedCredits: balance.consumedCredits,
        reused: true,
      };
    }

    if (input.eventKey !== resolution.keys.reversal) {
      throw new Error("REVIEW_CREDIT_REVERSAL_KEY_CONFLICT");
    }
  }

  /*
   * Consumed credits are terminal.
   * No automatic refund is permitted.
   */
  if (resolution.state === "CONSUMED") {
    return {
      eventKey: resolution.keys.reversal,
      reversedCredits: 0,
      reservedCredits: balance.reservedCredits,
      consumedCredits: balance.consumedCredits,
      reused: false,
    };
  }

  if (resolution.state === "UNRESERVED") {
    const previous = [...history]
      .reverse()
      .find((row) => row.entryType === "REVERSAL");

    if (previous) {
      if (
        typeof previous.eventKey !== "string" ||
        previous.eventKey.length === 0
      ) {
        throw new Error("REVIEW_CREDIT_REVERSAL_EVENT_CONFLICT");
      }

      if (
        input.eventKey !== undefined &&
        input.eventKey !== previous.eventKey
      ) {
        throw new Error("REVIEW_CREDIT_REVERSAL_KEY_CONFLICT");
      }

      const existing = await readScopedReviewCreditEvent(
        tx,
        {
          organizationId: input.organizationId,
          assignmentId: input.assignmentId,
          reviewRequestId: input.reviewRequestId,
          vendorId: input.vendorId,
          eventKey: previous.eventKey,
          entryType: "REVERSAL",
        },
      );

      if (!existing.found || existing.entryId !== previous.id) {
        throw new Error("REVIEW_CREDIT_REVERSAL_EVENT_CONFLICT");
      }

      return {
        eventKey: previous.eventKey,
        reversedCredits: 0,
        reservedCredits: balance.reservedCredits,
        consumedCredits: balance.consumedCredits,
        reused: true,
      };
    }

    return {
      eventKey: resolution.keys.reversal,
      reversedCredits: 0,
      reservedCredits: balance.reservedCredits,
      consumedCredits: balance.consumedCredits,
      reused: false,
    };
  }

  /*
   * A reversal without a cycle identity is permitted
   * only for the first reservation cycle.
   *
   * Later cycles require an explicit active-cycle key.
   * This prevents a stale retry from refunding a newer
   * reservation.
   */
  if (
    resolution.cycle > 1 &&
    input.eventKey === undefined
  ) {
    throw new Error("REVIEW_CREDIT_REVERSAL_CYCLE_REQUIRED");
  }

  const eventKey = resolution.keys.reversal;

  const reservation = await readScopedReviewCreditEvent(
    tx,
    {
      organizationId: input.organizationId,
      assignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey: resolution.keys.reservation,
      entryType: "RESERVATION",
    },
  );

  if (!reservation.found) {
    throw new Error("REVIEW_CREDIT_RESERVATION_EVENT_MISSING");
  }

  const existingReversal = await readScopedReviewCreditEvent(
    tx,
    {
      organizationId: input.organizationId,
      assignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey,
      entryType: "REVERSAL",
    },
  );

  if (existingReversal.found) {
    throw new Error("REVIEW_CREDIT_REVERSAL_EVENT_CONFLICT");
  }

  const reversedCredits =
    balance.reservedCredits;

  const reversalNote =
    input.note ??
    `Reversed ${reversedCredits} reserved Truvern credit${
      reversedCredits === 1 ? "" : "s"
    }.`;

  const reversalMetadata = JSON.stringify({
    ...input.metadata,
    source: input.source,
    reason: input.reason ?? null,
    actorUserId: input.actorUserId,
    assessmentRunId:
      input.assessmentRunId ?? null,
    assignmentId: input.assignmentId,
    vendorId: input.vendorId,
    reviewRequestId:
      input.reviewRequestId,
    reversedCredits,
  });

  await insertReviewCreditReversal(tx, {
    organizationId: input.organizationId,
    assignmentId: input.assignmentId,
    reviewRequestId: input.reviewRequestId,
    vendorId: input.vendorId,
    eventKey,
    quantity: reversedCredits,
    note: reversalNote,
    metadataJson: reversalMetadata,
  });

  const postReversalState =
    await resolveLockedReviewCreditState(tx, input);

  const persistedReversal =
    await readScopedReviewCreditEvent(tx, {
      organizationId: input.organizationId,
      assignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey,
      entryType: "REVERSAL",
    });

  if (
    !persistedReversal.found ||
    postReversalState.resolution.state !== "UNRESERVED" ||
    postReversalState.balance.reservedCredits !== 0 ||
    postReversalState.balance.consumedCredits !== 0 ||
    reversedCredits !== 1
  ) {
    throw new Error(
      "REVIEW_CREDIT_REVERSAL_POST_STATE_CONFLICT",
    );
  }

  return {
    eventKey,
    reversedCredits,
    reservedCredits:
      postReversalState.balance.reservedCredits,
    consumedCredits:
      postReversalState.balance.consumedCredits,
    reused: false,
  };
}
