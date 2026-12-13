/**
 * Historical custom-template ownership resolution.
 *
 * This module is a pure decision boundary.
 *
 * It does not authenticate evidence, query a database,
 * grant authorization, or perform ownership assignments.
 *
 * Evidence must be independently authenticated before
 * being supplied to this function.
 */

export type HistoricalTemplateOwnershipInput = {
  templateId: number;
  source: string;
  isSystem: boolean;
  creatorUserId: number | null;
};

export type VerifiedHistoricalCreatorEvidence = {
  templateId: number;
  creatorUserId: number;
  provenance: "ORIGINAL_TEMPLATE_CREATION";
  verification: "VERIFIED";
};

export type HistoricalOwnershipDecision =
  | { kind: "PRESERVE_NON_CUSTOM" }
  | { kind: "PRESERVE_EXISTING"; creatorUserId: number }
  | { kind: "INVALID_TEMPLATE" }
  | { kind: "INVALID_EXISTING_CREATOR" }
  | { kind: "UNRESOLVED_NO_EVIDENCE" }
  | { kind: "UNRESOLVED_INVALID_EVIDENCE" }
  | { kind: "UNRESOLVED_CONFLICT" }
  | { kind: "UNRESOLVED_CREATOR_NOT_FOUND" }
  | {
      kind: "ELIGIBLE_FOR_CONDITIONAL_BACKFILL";
      templateId: number;
      creatorUserId: number;
    };

function positiveSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

export function resolveHistoricalTemplateOwnership(
  template: HistoricalTemplateOwnershipInput,
  evidence: readonly VerifiedHistoricalCreatorEvidence[],
  existingUserIds: ReadonlySet<number>,
): HistoricalOwnershipDecision {
  if (
    !template ||
    !positiveSafeInteger(template.templateId) ||
    typeof template.source !== "string" ||
    typeof template.isSystem !== "boolean"
  ) {
    return { kind: "INVALID_TEMPLATE" };
  }

  if (template.source !== "CUSTOM" || template.isSystem) {
    return { kind: "PRESERVE_NON_CUSTOM" };
  }

  if (template.creatorUserId !== null) {
    if (
      !positiveSafeInteger(template.creatorUserId) ||
      !existingUserIds.has(template.creatorUserId)
    ) {
      return { kind: "INVALID_EXISTING_CREATOR" };
    }

    return {
      kind: "PRESERVE_EXISTING",
      creatorUserId: template.creatorUserId,
    };
  }

  if (!Array.isArray(evidence)) {
    return { kind: "UNRESOLVED_INVALID_EVIDENCE" };
  }

  if (evidence.length === 0) {
    return { kind: "UNRESOLVED_NO_EVIDENCE" };
  }

  const candidates = new Set<number>();

  for (const record of evidence) {
    if (
      !record ||
      record.templateId !== template.templateId ||
      !positiveSafeInteger(record.creatorUserId) ||
      record.provenance !== "ORIGINAL_TEMPLATE_CREATION" ||
      record.verification !== "VERIFIED"
    ) {
      return { kind: "UNRESOLVED_INVALID_EVIDENCE" };
    }

    candidates.add(record.creatorUserId);
  }

  if (candidates.size !== 1) {
    return { kind: "UNRESOLVED_CONFLICT" };
  }

  const creatorUserId = candidates.values().next().value;

  if (
    !positiveSafeInteger(creatorUserId) ||
    !existingUserIds.has(creatorUserId)
  ) {
    return { kind: "UNRESOLVED_CREATOR_NOT_FOUND" };
  }

  return {
    kind: "ELIGIBLE_FOR_CONDITIONAL_BACKFILL",
    templateId: template.templateId,
    creatorUserId,
  };
}