BEGIN;
-- Apply both tables and indexes in one transaction.
CREATE TABLE public."TruvernAutoPurchaseConsent" (
  "consentId" uuid PRIMARY KEY,
  "organizationId" integer NOT NULL REFERENCES public."Organization"(id),
  "authorizedByUserId" varchar(512) NOT NULL CHECK (length("authorizedByUserId") > 0),
  "policyVersion" text NOT NULL CHECK ("policyVersion" = 'TRUVERN_STARTER_V1'),
  "packKey" text NOT NULL CHECK ("packKey" = 'starter'),
  credits integer NOT NULL CHECK (credits = 5),
  "amountMinor" integer NOT NULL CHECK ("amountMinor" = 325000),
  currency text NOT NULL CHECK (currency = 'usd'),
  threshold integer NOT NULL CHECK (threshold = 2),
  "paymentMethodReference" varchar(128) NOT NULL
    CHECK ("paymentMethodReference" ~ '^pm_[a-zA-Z0-9]{1,125}$'),
  enabled boolean NOT NULL,
  active boolean NOT NULL DEFAULT true,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "revokedAt" timestamptz,
  "revokedByUserId" varchar(512),
  UNIQUE ("organizationId", "consentId"),
  CHECK (
    (active AND "revokedAt" IS NULL AND "revokedByUserId" IS NULL)
    OR (NOT active AND "revokedAt" IS NOT NULL AND length("revokedByUserId") > 0
        AND "revokedByUserId" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "TruvernAutoPurchaseConsent_active_org"
  ON public."TruvernAutoPurchaseConsent" ("organizationId") WHERE active;

CREATE TABLE public."TruvernAutoPurchaseClaim" (
  "claimId" uuid PRIMARY KEY,
  "organizationId" integer NOT NULL,
  "consentId" uuid NOT NULL,
  "idempotencyKey" text NOT NULL UNIQUE
    CHECK ("idempotencyKey" = 'truvern:auto-purchase:' || "claimId"::text),
  "availableCredits" integer NOT NULL CHECK ("availableCredits" BETWEEN 0 AND 2),
  status text NOT NULL DEFAULT 'CLAIMED'
    CHECK (status IN ('CLAIMED', 'PENDING', 'UNKNOWN', 'FAILED', 'PAID', 'CREDITED', 'CANCELLED')),
  "paidPaymentReference" varchar(128) UNIQUE
    CHECK ("paidPaymentReference" ~ '^pi_[a-zA-Z0-9]{1,125}$'),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY ("organizationId", "consentId")
    REFERENCES public."TruvernAutoPurchaseConsent" ("organizationId", "consentId"),
  CHECK ((status IN ('PAID', 'CREDITED')) = ("paidPaymentReference" IS NOT NULL))
);

CREATE UNIQUE INDEX "TruvernAutoPurchaseClaim_unresolved_org"
  ON public."TruvernAutoPurchaseClaim" ("organizationId")
  WHERE status IN ('CLAIMED', 'PENDING', 'UNKNOWN', 'PAID');

CREATE INDEX "TruvernAutoPurchaseClaim_failed_consent"
  ON public."TruvernAutoPurchaseClaim" ("organizationId", "consentId") WHERE status = 'FAILED';
ALTER TABLE public."TruvernAutoPurchaseConsent"
  ADD COLUMN "stripeSetupSessionId" varchar(255) UNIQUE,
  ADD COLUMN "lastWorkerCheckAt" timestamptz;
COMMIT;
