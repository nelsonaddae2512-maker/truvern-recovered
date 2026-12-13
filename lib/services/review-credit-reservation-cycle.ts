/**
 * Pure managed-review credit history resolver.
 *
 * This module performs no persistence, authorization,
 * locking, or workflow mutation.
 *
 * The caller must supply complete, authenticated,
 * assignment-scoped ledger history while holding
 * the required transaction locks.
 */

export type ReviewCreditCycleScope = {
  organizationId: number;
  assignmentId: number;
  reviewRequestId: number | null;
  vendorId: number;
};

export type ReviewCreditCycleEvent = {
  id: number;
  organizationId: number | null;
  reviewAssignmentId: number | null;
  reviewRequestId: number | null;
  vendorId: number | null;
  eventKey: string | null;
  entryType: string | null;
  fundingSource: string | null;
  status: string | null;
  quantity: number | null;
  availableDelta: number;
  reservedDelta: number;
  consumedDelta: number;
};

export type ReviewCreditCycleKeys = {
  reservation: string;
  reversal: string;
  consumption: string;
};

export type ReviewCreditCycleResolution =
  | {
      state: "UNRESERVED";
      nextCycle: number;
      keys: ReviewCreditCycleKeys;
    }
  | {
      state: "RESERVED";
      cycle: number;
      keys: ReviewCreditCycleKeys;
    }
  | {
      state: "CONSUMED";
      cycle: number;
      keys: ReviewCreditCycleKeys;
    };

function validId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function assertScope(scope: ReviewCreditCycleScope): void {
  if (
    !validId(scope.organizationId) ||
    !validId(scope.assignmentId) ||
    !validId(scope.vendorId) ||
    (
      scope.reviewRequestId !== null &&
      !validId(scope.reviewRequestId)
    )
  ) {
    throw new Error("INVALID_REVIEW_CREDIT_CYCLE_SCOPE");
  }
}

export function buildReviewCreditCycleKeys(
  scope: ReviewCreditCycleScope,
  cycle: number,
): ReviewCreditCycleKeys {
  assertScope(scope);

  if (!validId(cycle)) {
    throw new Error("INVALID_REVIEW_CREDIT_CYCLE_NUMBER");
  }

  const prefix =
    `review:${scope.assignmentId}:cycle:${cycle}`;

  return {
    reservation: `${prefix}:reservation`,
    reversal: `${prefix}:reservation_reversal`,
    consumption: `${prefix}:consumption`,
  };
}

function legacyKeys(
  assignmentId: number,
): ReviewCreditCycleKeys {
  return {
    reservation:
      `review:${assignmentId}:reservation`,
    reversal:
      `review:${assignmentId}:reservation_reversal`,
    consumption:
      `review:${assignmentId}:consumption`,
  };
}

function assertEventScope(
  scope: ReviewCreditCycleScope,
  event: ReviewCreditCycleEvent,
): void {
  if (
    !validId(event.id) ||
    event.organizationId !== scope.organizationId ||
    event.reviewAssignmentId !== scope.assignmentId ||
    event.reviewRequestId !== scope.reviewRequestId ||
    event.vendorId !== scope.vendorId ||
    event.fundingSource !== "PREPAID_CREDITS" ||
    event.status !== "POSTED" ||
    event.quantity !== 1 ||
    typeof event.eventKey !== "string" ||
    event.eventKey.length === 0
  ) {
    throw new Error("REVIEW_CREDIT_CYCLE_EVENT_CONFLICT");
  }
}

function assertDeltas(
  event: ReviewCreditCycleEvent,
  available: number,
  reserved: number,
  consumed: number,
): void {
  if (
    event.availableDelta !== available ||
    event.reservedDelta !== reserved ||
    event.consumedDelta !== consumed
  ) {
    throw new Error("REVIEW_CREDIT_CYCLE_DELTA_CONFLICT");
  }
}

/**
 * Strictly reconstruct recognized reservation cycles.
 *
 * Unknown historical event formats are rejected.
 * Legacy aliases must not be guessed or silently
 * converted into a recognized event.
 */
export function resolveReviewCreditReservationCycle(
  scope: ReviewCreditCycleScope,
  history: readonly ReviewCreditCycleEvent[],
): ReviewCreditCycleResolution {
  assertScope(scope);

  if (!Array.isArray(history)) {
    throw new Error("INVALID_REVIEW_CREDIT_CYCLE_HISTORY");
  }

  const ordered = [...history];

  for (const event of ordered) {
    assertEventScope(scope, event);
  }

  ordered.sort((left, right) => left.id - right.id);

  const seenIds = new Set<number>();
  const seenKeys = new Set<string>();

  let cycle = 1;

  let state: "UNRESERVED" | "RESERVED" | "CONSUMED" =
    "UNRESERVED";

  let keys = buildReviewCreditCycleKeys(scope, cycle);

  for (const event of ordered) {
    const eventKey = event.eventKey as string;

    if (
      seenIds.has(event.id) ||
      seenKeys.has(eventKey)
    ) {
      throw new Error("DUPLICATE_REVIEW_CREDIT_CYCLE_EVENT");
    }

    seenIds.add(event.id);
    seenKeys.add(eventKey);

    if (event.entryType === "RESERVATION") {
      if (state !== "UNRESERVED") {
        throw new Error("INVALID_REVIEW_CREDIT_RESERVATION_STATE");
      }

      const canonical = buildReviewCreditCycleKeys(
        scope,
        cycle,
      );

      const legacy = legacyKeys(scope.assignmentId);

      if (eventKey === canonical.reservation) {
        keys = canonical;
      } else if (
        cycle === 1 &&
        eventKey === legacy.reservation
      ) {
        keys = legacy;
      } else {
        throw new Error("REVIEW_CREDIT_RESERVATION_KEY_CONFLICT");
      }

      assertDeltas(event, -1, 1, 0);

      state = "RESERVED";
      continue;
    }

    if (event.entryType === "REVERSAL") {
      if (
        state !== "RESERVED" ||
        eventKey !== keys.reversal
      ) {
        throw new Error("INVALID_REVIEW_CREDIT_REVERSAL_STATE");
      }

      assertDeltas(event, 1, -1, 0);

      if (cycle === Number.MAX_SAFE_INTEGER) {
        throw new Error("REVIEW_CREDIT_CYCLE_OVERFLOW");
      }

      cycle += 1;
      keys = buildReviewCreditCycleKeys(scope, cycle);
      state = "UNRESERVED";
      continue;
    }

    if (event.entryType === "CONSUMPTION") {
      if (
        state !== "RESERVED" ||
        eventKey !== keys.consumption
      ) {
        throw new Error("INVALID_REVIEW_CREDIT_CONSUMPTION_STATE");
      }

      assertDeltas(event, 0, -1, 1);

      state = "CONSUMED";
      continue;
    }

    throw new Error("UNKNOWN_REVIEW_CREDIT_CYCLE_EVENT");
  }

  if (state === "UNRESERVED") {
    return {
      state: "UNRESERVED",
      nextCycle: cycle,
      keys,
    };
  }

  if (state === "RESERVED") {
    return {
      state: "RESERVED",
      cycle,
      keys,
    };
  }

  return {
    state: "CONSUMED",
    cycle,
    keys,
  };
}