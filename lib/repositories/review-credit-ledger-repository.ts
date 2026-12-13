import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";

export type ReviewCreditTransaction =
  Parameters<
    Parameters<typeof prisma.$transaction>[0]
  >[0];

export type ReviewCreditBalance = {
  reservedCredits: number;
  consumedCredits: number;
};

export type InsertReviewCreditLedgerEntryInput = {
  organizationId: number;
  assignmentId: number;
  reviewRequestId: number | null;
  vendorId: number;
  eventKey: string;
  quantity: number;
  note: string;
  metadataJson: string;
};

export async function getAvailableReviewCredits(
  tx: ReviewCreditTransaction,
  organizationId: number,
): Promise<number> {
  const result =
    await tx.truvernCreditLedgerEntry.aggregate({
      where: {
        organizationId,
        status: "POSTED",
      },
      _sum: {
        availableDelta: true,
      },
    });

  return Number(
    result._sum.availableDelta ?? 0,
  );
}

export async function getReviewCreditBalance(
  tx: ReviewCreditTransaction,
  input: {
    organizationId: number;
    assignmentId: number;
  },
): Promise<ReviewCreditBalance> {
  const result =
    await tx.truvernCreditLedgerEntry.aggregate({
      where: {
        organizationId: input.organizationId,
        reviewAssignmentId: input.assignmentId,
        status: "POSTED",
      },
      _sum: {
        reservedDelta: true,
        consumedDelta: true,
      },
    });

  return {
    reservedCredits: Number(
      result._sum.reservedDelta ?? 0,
    ),
    consumedCredits: Number(
      result._sum.consumedDelta ?? 0,
    ),
  };
}

export async function reviewCreditEventExists(
  tx: ReviewCreditTransaction,
  eventKey: string,
): Promise<boolean> {
  const existing =
    await tx.truvernCreditLedgerEntry.findFirst({
      where: {
        eventKey,
        status: "POSTED",
      },
      select: {
        id: true,
      },
    });

  return existing !== null;
}

export async function insertReviewCreditReservation(
  tx: ReviewCreditTransaction,
  input: InsertReviewCreditLedgerEntryInput,
): Promise<void> {
  if (input.quantity !== 1) {
    throw new Error("INVALID_REVIEW_CREDIT_RESERVATION_QUANTITY");
  }
  const existing =
    await tx.truvernCreditLedgerEntry.findFirst({
      where: {
        eventKey: input.eventKey,
      },
      select: {
        id: true,
      },
    });

  if (existing) {
    throw new Error("REVIEW_CREDIT_RESERVATION_EVENT_COLLISION");
  }

  await tx.truvernCreditLedgerEntry.create({
    data: {
      organizationId: input.organizationId,
      reviewAssignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey: input.eventKey,
      entryType: "RESERVATION",
      fundingSource: "PREPAID_CREDITS",
      status: "POSTED",
      availableDelta: -input.quantity,
      reservedDelta: input.quantity,
      consumedDelta: 0,
      quantity: input.quantity,
      note: input.note,
      metadataJson: JSON.parse(input.metadataJson),
      createdAt: new Date(),
    },
  });
}

export async function insertReviewCreditReversal(
  tx: ReviewCreditTransaction,
  input: InsertReviewCreditLedgerEntryInput,
): Promise<void> {
  if (input.quantity !== 1) {
    throw new Error("INVALID_REVIEW_CREDIT_REVERSAL_QUANTITY");
  }
  const existing =
    await tx.truvernCreditLedgerEntry.findFirst({
      where: {
        eventKey: input.eventKey,
      },
      select: {
        id: true,
      },
    });

  if (existing) {
    throw new Error("REVIEW_CREDIT_REVERSAL_EVENT_COLLISION");
  }

  await tx.truvernCreditLedgerEntry.create({
    data: {
      organizationId: input.organizationId,
      reviewAssignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey: input.eventKey,
      entryType: "REVERSAL",
      fundingSource: "PREPAID_CREDITS",
      status: "POSTED",
      availableDelta: input.quantity,
      reservedDelta: -input.quantity,
      consumedDelta: 0,
      quantity: input.quantity,
      note: input.note,
      metadataJson: JSON.parse(input.metadataJson),
      createdAt: new Date(),
    },
  });
}
export async function aggregateTruvernCreditLedger<
  T extends Prisma.TruvernCreditLedgerEntryAggregateArgs,
>(
  args: Prisma.SelectSubset<
    T,
    Prisma.TruvernCreditLedgerEntryAggregateArgs
  >,
  client: ReviewCreditTransaction | typeof prisma = prisma,
) {
  return client.truvernCreditLedgerEntry.aggregate(args);
}
export async function findFirstTruvernCreditLedgerEntry<
  T extends Prisma.TruvernCreditLedgerEntryFindFirstArgs,
>(
  args: Prisma.SelectSubset<
    T,
    Prisma.TruvernCreditLedgerEntryFindFirstArgs
  >,
  client: ReviewCreditTransaction | typeof prisma = prisma,
): Promise<
  Prisma.TruvernCreditLedgerEntryGetPayload<T> | null
> {
  return client.truvernCreditLedgerEntry.findFirst(args);
}
export async function createTruvernCreditLedgerEntry<
  T extends Prisma.TruvernCreditLedgerEntryCreateArgs,
>(
  args: Prisma.SelectSubset<
    T,
    Prisma.TruvernCreditLedgerEntryCreateArgs
  >,
  client: ReviewCreditTransaction | typeof prisma = prisma,
): Promise<
  Prisma.TruvernCreditLedgerEntryGetPayload<T>
> {
  return client.truvernCreditLedgerEntry.create(args);
}

/**
 * Strict reader for a single managed-review ledger event.
 *
 * An absent event is distinguishable from a conflicting
 * event. A conflicting event must never authorize reuse.
 *
 * This reader does not acquire locks, authorize a review
 * workflow, or establish complete historical coverage.
 */
export type ScopedReviewCreditEventType =
  | "RESERVATION"
  | "REVERSAL"
  | "CONSUMPTION";

export type ScopedReviewCreditEventInput = {
  organizationId: number;
  assignmentId: number;
  reviewRequestId: number | null;
  vendorId: number;
  eventKey: string;
  entryType: ScopedReviewCreditEventType;
};

export type ScopedReviewCreditEventResult =
  | {
      found: false;
      eventKey: string;
    }
  | {
      found: true;
      eventKey: string;
      entryId: number;
      entryType: ScopedReviewCreditEventType;
      quantity: 1;
      availableDelta: number;
      reservedDelta: number;
      consumedDelta: number;
    };

function assertScopedReviewCreditEventInput(
  input: ScopedReviewCreditEventInput,
): void {
  const positiveId = (value: unknown): boolean =>
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0;

  if (
    !positiveId(input.organizationId) ||
    !positiveId(input.assignmentId) ||
    !positiveId(input.vendorId) ||
    (
      input.reviewRequestId !== null &&
      !positiveId(input.reviewRequestId)
    ) ||
    typeof input.eventKey !== "string" ||
    input.eventKey.length === 0 ||
    input.eventKey.trim() !== input.eventKey
  ) {
    throw new Error("INVALID_REVIEW_CREDIT_EVENT_SCOPE");
  }

  if (
    input.entryType !== "RESERVATION" &&
    input.entryType !== "REVERSAL" &&
    input.entryType !== "CONSUMPTION"
  ) {
    throw new Error("INVALID_REVIEW_CREDIT_EVENT_TYPE");
  }
}

export async function readScopedReviewCreditEvent(
  tx: ReviewCreditTransaction,
  input: ScopedReviewCreditEventInput,
): Promise<ScopedReviewCreditEventResult> {
  assertScopedReviewCreditEventInput(input);

  /*
   * Search by the globally unique event key without
   * filtering by tenant or status.
   *
   * Filtering prematurely could conceal a conflicting
   * event and incorrectly report that the key is absent.
   */
  const existing =
    await tx.truvernCreditLedgerEntry.findUnique({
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
      },
    });

  if (existing === null) {
    return {
      found: false,
      eventKey: input.eventKey,
    };
  }

  if (
    !Number.isSafeInteger(existing.id) ||
    existing.id <= 0 ||
    existing.eventKey !== input.eventKey ||
    existing.organizationId !== input.organizationId ||
    existing.reviewAssignmentId !== input.assignmentId ||
    existing.reviewRequestId !== input.reviewRequestId ||
    existing.vendorId !== input.vendorId ||
    existing.entryType !== input.entryType ||
    existing.fundingSource !== "PREPAID_CREDITS" ||
    existing.status !== "POSTED" ||
    existing.quantity !== 1
  ) {
    throw new Error("REVIEW_CREDIT_EVENT_IDENTITY_CONFLICT");
  }

  let availableDelta: number;
  let reservedDelta: number;
  let consumedDelta: number;

  switch (input.entryType) {
    case "RESERVATION":
      availableDelta = -1;
      reservedDelta = 1;
      consumedDelta = 0;
      break;

    case "REVERSAL":
      availableDelta = 1;
      reservedDelta = -1;
      consumedDelta = 0;
      break;

    case "CONSUMPTION":
      availableDelta = 0;
      reservedDelta = -1;
      consumedDelta = 1;
      break;

    default:
      throw new Error("INVALID_REVIEW_CREDIT_EVENT_TYPE");
  }

  if (
    existing.availableDelta !== availableDelta ||
    existing.reservedDelta !== reservedDelta ||
    existing.consumedDelta !== consumedDelta
  ) {
    throw new Error("REVIEW_CREDIT_EVENT_ACCOUNTING_CONFLICT");
  }

  return {
    found: true,
    eventKey: input.eventKey,
    entryId: existing.id,
    entryType: input.entryType,
    quantity: 1,
    availableDelta,
    reservedDelta,
    consumedDelta,
  };
}


// Organization credit serialization foundation.
// Call inside an interactive Read Committed transaction,
// before acquiring workflow locks or reading credit state.
// Every competing credit writer must participate.

export async function acquireOrganizationReviewCreditLock(
  tx: ReviewCreditTransaction,
  organizationId: number,
): Promise<void> {
  if (
    !Number.isSafeInteger(organizationId) ||
    organizationId <= 0 ||
    organizationId > 2147483647
  ) {
    throw new Error("INVALID_CREDIT_ORGANIZATION_ID");
  }

  await tx.$executeRaw`
    select pg_advisory_xact_lock(
      1414682179::bigint * 4294967296::bigint
      + ${organizationId}::bigint
    )
  `;
}

export type CompleteReviewCreditHistoryRow = {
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
  metadataJson: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
};

// Intentionally do not filter by organization, status,
// event type, or funding source. Conflicting records
// must remain visible to the authoritative validator.
//
// This internal reader does not establish authorization.
// Callers must validate the assignment scope before use
// and must not expose raw ledger rows to API responses.
//
// Rows whose assignment identity is absent or incorrect
// require separate event-key and provenance reconciliation.

export async function readCompleteReviewCreditHistory(
  tx: ReviewCreditTransaction,
  assignmentId: number,
): Promise<CompleteReviewCreditHistoryRow[]> {
  if (
    !Number.isSafeInteger(assignmentId) ||
    assignmentId <= 0 ||
    assignmentId > 2147483647
  ) {
    throw new Error("INVALID_CREDIT_ASSIGNMENT_ID");
  }

  return tx.truvernCreditLedgerEntry.findMany({
    where: {
      reviewAssignmentId: assignmentId,
    },
    select: {
      id: true,
      organizationId: true,
      reviewAssignmentId: true,
      reviewRequestId: true,
      vendorId: true,
      eventKey: true,
      entryType: true,
      fundingSource: true,
      status: true,
      quantity: true,
      availableDelta: true,
      reservedDelta: true,
      consumedDelta: true,
      metadataJson: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: {
      id: "asc",
    },
  });
}

