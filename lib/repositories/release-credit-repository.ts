import "server-only";

import type {
  ReviewCreditTransaction,
} from "@/lib/repositories/review-credit-ledger-repository";

export type InsertCreditConsumptionInput = {
  organizationId: number;
  assignmentId: number;
  reviewRequestId: number | null;
  vendorId: number;
  eventKey: string;
  responseId: number;
  actorUserId: string;
  vendorName?: string | null;
};

function requirePositiveId(
  value: number,
  field: string,
): void {
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 2147483647
  ) {
    throw new Error(
      `INVALID_CONSUMPTION_IDENTITY:${field}`,
    );
  }
}

export async function insertCreditConsumptionLedgerEntry(
  tx: ReviewCreditTransaction,
  input: InsertCreditConsumptionInput,
): Promise<void> {
  requirePositiveId(
    input.organizationId,
    "organizationId",
  );
  requirePositiveId(
    input.assignmentId,
    "assignmentId",
  );
  requirePositiveId(input.vendorId, "vendorId");
  requirePositiveId(input.responseId, "responseId");

  if (input.reviewRequestId !== null) {
    requirePositiveId(
      input.reviewRequestId,
      "reviewRequestId",
    );
  }

  if (
    typeof input.actorUserId !== "string" ||
    !input.actorUserId.trim()
  ) {
    throw new Error(
      "INVALID_CONSUMPTION_ACTOR",
    );
  }

  const legacyKey =
    `review:${input.assignmentId}:consumption`;

  const cyclePrefix =
    `review:${input.assignmentId}:cycle:`;

  const suffix = ":consumption";

  let validKey = input.eventKey === legacyKey;

  if (
    typeof input.eventKey === "string" &&
    input.eventKey.startsWith(cyclePrefix) &&
    input.eventKey.endsWith(suffix)
  ) {
    const cycleText = input.eventKey.slice(
      cyclePrefix.length,
      -suffix.length,
    );

    const cycle = Number(cycleText);

    validKey =
      /^[1-9][0-9]*$/.test(cycleText) &&
      Number.isSafeInteger(cycle) &&
      cycle > 0 &&
      String(cycle) === cycleText;
  }

  if (!validKey) {
    throw new Error(
      "INVALID_CONSUMPTION_EVENT_KEY",
    );
  }

  await tx.truvernCreditLedgerEntry.create({
    data: {
      organizationId: input.organizationId,
      reviewAssignmentId: input.assignmentId,
      reviewRequestId: input.reviewRequestId,
      vendorId: input.vendorId,
      eventKey: input.eventKey,
      entryType: "CONSUMPTION",
      fundingSource: "PREPAID_CREDITS",
      status: "POSTED",
      availableDelta: 0,
      reservedDelta: -1,
      consumedDelta: 1,
      quantity: 1,
      note:
        "Consumed 1 reserved Truvern credit after release confirmation.",
      metadataJson: {
        source: "review_release_confirmation",
        organizationId: input.organizationId,
        assignmentId: input.assignmentId,
        reviewRequestId: input.reviewRequestId,
        responseId: input.responseId,
        vendorId: input.vendorId,
        vendorName: input.vendorName ?? null,
        actorUserId: input.actorUserId,
        consumedCredits: 1,
      },
      createdAt: new Date(),
    },
  });
}
