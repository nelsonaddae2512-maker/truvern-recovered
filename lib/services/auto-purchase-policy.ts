export const AUTO_PURCHASE_POLICY = Object.freeze({
  version: "TRUVERN_STARTER_V1",
  threshold: 2,
  packKey: "starter",
  packName: "Starter",
  credits: 5,
  amountMinor: 325000,
  currency: "usd",
} as const);

const MAX_INT = 2147483647;

export type AutoPurchaseConsent = {
  organizationId: number;
  consentId: string;
  authorizedByUserId: string;
  active: boolean;
  revoked: boolean;
  policyVersion: string;
  packKey: string;
  credits: number;
  amountMinor: number;
  currency: string;
  paymentMethodReference: string;
};

export type AutoPurchaseInput = {
  organizationId: number;
  availableCredits: number;
  enabled: boolean;
  pendingPurchase: boolean;
  paymentFailureBlocked: boolean;
  consent: AutoPurchaseConsent | null;
};

export type AutoPurchaseDecision =
  | {
      eligible: false;
      reason:
        | "INVALID_CONTEXT"
        | "DISABLED"
        | "ABOVE_THRESHOLD"
        | "PURCHASE_PENDING"
        | "PAYMENT_FAILURE_BLOCKED"
        | "CONSENT_REQUIRED"
        | "CONSENT_INVALID";
    }
  | {
      eligible: true;
      organizationId: number;
      consentId: string;
      policyVersion: typeof AUTO_PURCHASE_POLICY.version;
      packKey: typeof AUTO_PURCHASE_POLICY.packKey;
      credits: typeof AUTO_PURCHASE_POLICY.credits;
      amountMinor: typeof AUTO_PURCHASE_POLICY.amountMinor;
      currency: typeof AUTO_PURCHASE_POLICY.currency;
    };

function validOrganizationId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_INT
  );
}

function validIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value
  );
}

export function evaluateAutoPurchase(
  input: AutoPurchaseInput,
): AutoPurchaseDecision {
  if (
    !input ||
    typeof input !== "object" ||
    !validOrganizationId(input.organizationId) ||
    !Number.isSafeInteger(input.availableCredits) ||
    input.availableCredits < 0 ||
    input.availableCredits > MAX_INT ||
    typeof input.enabled !== "boolean" ||
    typeof input.pendingPurchase !== "boolean" ||
    typeof input.paymentFailureBlocked !== "boolean"
  ) {
    return { eligible: false, reason: "INVALID_CONTEXT" };
  }

  if (!input.enabled) {
    return { eligible: false, reason: "DISABLED" };
  }

  if (
    input.availableCredits >
    AUTO_PURCHASE_POLICY.threshold
  ) {
    return { eligible: false, reason: "ABOVE_THRESHOLD" };
  }

  if (input.pendingPurchase) {
    return { eligible: false, reason: "PURCHASE_PENDING" };
  }

  if (input.paymentFailureBlocked) {
    return {
      eligible: false,
      reason: "PAYMENT_FAILURE_BLOCKED",
    };
  }

  const consent = input.consent;

  if (consent === null) {
    return { eligible: false, reason: "CONSENT_REQUIRED" };
  }

  if (
    !consent ||
    typeof consent !== "object" ||
    Array.isArray(consent) ||
    consent.organizationId !== input.organizationId ||
    consent.active !== true ||
    consent.revoked !== false ||
    !validIdentity(consent.consentId) ||
    !validIdentity(consent.authorizedByUserId) ||
    !validIdentity(consent.paymentMethodReference) ||
    consent.policyVersion !== AUTO_PURCHASE_POLICY.version ||
    consent.packKey !== AUTO_PURCHASE_POLICY.packKey ||
    consent.credits !== AUTO_PURCHASE_POLICY.credits ||
    consent.amountMinor !== AUTO_PURCHASE_POLICY.amountMinor ||
    consent.currency !== AUTO_PURCHASE_POLICY.currency
  ) {
    return { eligible: false, reason: "CONSENT_INVALID" };
  }

  return {
    eligible: true,
    organizationId: input.organizationId,
    consentId: consent.consentId,
    policyVersion: AUTO_PURCHASE_POLICY.version,
    packKey: AUTO_PURCHASE_POLICY.packKey,
    credits: AUTO_PURCHASE_POLICY.credits,
    amountMinor: AUTO_PURCHASE_POLICY.amountMinor,
    currency: AUTO_PURCHASE_POLICY.currency,
  };
}