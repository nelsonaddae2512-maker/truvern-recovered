/**
 * Pure authorization policy.
 *
 * All inputs must come from trusted server-side identity,
 * organization-provenance, membership, and template lookups.
 *
 * Never use a client-supplied creator ID or ownership flag.
 */

export type CustomAssessmentActor = {
  dbUserId: number | null;
  organizationId: number | null;
  organizationCreatedByActor: boolean;
  organizationAuthorized: boolean;
};

export type CustomAssessmentTemplate = {
  source: string | null;
  isSystem: boolean;
  creatorUserId: number | null;
  isActive: boolean;
};

export type AssessmentTemplateAction =
  | "READ"
  | "EDIT"
  | "SELECT"
  | "LAUNCH";

export type CustomAssessmentDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "INVALID_ACTOR"
        | "ORGANIZATION_FORBIDDEN"
        | "CREATOR_MISMATCH"
        | "TEMPLATE_UNAVAILABLE"
        | "SYSTEM_POLICY_REQUIRED";
    };

function validId(value: number | null): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

export function authorizeCustomAssessment(input: {
  actor: CustomAssessmentActor;
  template: CustomAssessmentTemplate;
  action: AssessmentTemplateAction;
}): CustomAssessmentDecision {
  const { actor, template, action } = input;

  if (
    !validId(actor.dbUserId) ||
    !validId(actor.organizationId)
  ) {
    return { allowed: false, reason: "INVALID_ACTOR" };
  }

  if (
    actor.organizationAuthorized !== true
  ) {
    return {
      allowed: false,
      reason: "ORGANIZATION_FORBIDDEN",
    };
  }

  // System templates must use their existing plan/workflow
  // eligibility checks, never the custom-template path.
  if (template.isSystem || template.source !== "CUSTOM") {
    return {
      allowed: false,
      reason: "SYSTEM_POLICY_REQUIRED",
    };
  }

  if (
    !validId(template.creatorUserId) ||
    template.creatorUserId !== actor.dbUserId
  ) {
    return {
      allowed: false,
      reason: "CREATOR_MISMATCH",
    };
  }

  if (
    (action === "SELECT" || action === "LAUNCH") &&
    template.isActive !== true
  ) {
    return {
      allowed: false,
      reason: "TEMPLATE_UNAVAILABLE",
    };
  }

  return { allowed: true };
}