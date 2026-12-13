import { NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { getGovernanceActor } from "@/lib/auth/truvern-governance";
import { governanceAuthErrorResponse, governanceForbidden } from "@/lib/auth/governance-auth-errors";
import { requireDbOrganization } from "@/lib/org-db";
import { autoPurchaseEnabled, checkoutTerms, finishAutoPurchaseSetup } from "@/lib/services/auto-purchase-application";
import { revokeAutoPurchaseConsent } from "@/lib/services/auto-purchase-consent-claims";
import { AutoPurchaseBillingError, beginStripeAutoPurchaseSetup } from "@/lib/services/stripe-auto-purchase-provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const terms = z.strictObject({
  policyVersion: z.literal(checkoutTerms.policyVersion), packKey: z.literal(checkoutTerms.packKey),
  credits: z.literal(checkoutTerms.credits), amountMinor: z.literal(checkoutTerms.amountMinor),
  currency: z.literal(checkoutTerms.currency), threshold: z.literal(checkoutTerms.threshold),
});
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("begin"), accept: z.literal(true), terms }),
  z.strictObject({ action: z.literal("finish"), sessionId: z.string().regex(/^cs_(?:test|live)_[a-zA-Z0-9]{1,240}$/) }),
  z.strictObject({ action: z.literal("revoke"), consentId: z.uuid() }),
]);

async function billingActor() {
  const organization = await requireDbOrganization();
  const actor = await getGovernanceActor();
  if (!("id" in organization) || organization.id !== actor.organizationId ||
      (actor.role !== "OWNER" && actor.role !== "ADMIN")) {
    throw governanceForbidden("Selected organization billing authorization is required.");
  }
  return { organizationId: organization.id, userId: actor.userId };
}

function trustedOrigin(): string {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_APP_URL ?? "");
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {
    // Reject an absent or invalid configured application origin.
  }
  throw new AutoPurchaseBillingError("The billing origin is unavailable.");
}

const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

function failure(error: unknown) {
  const authorization = governanceAuthErrorResponse(error);
  if (authorization) return authorization;
  if (error instanceof AutoPurchaseBillingError) return json({ error: error.message }, 409);
  if (error instanceof Error && error.message === "AUTO_PURCHASE_CONSENT_UNAUTHORIZED") {
    return json({ error: "Billing authorization is required." }, 403);
  }
  return json({ error: "Auto-purchase could not be updated." }, 500);
}

export async function GET() {
  if (!autoPurchaseEnabled()) return json({ error: "Auto-purchase is unavailable." }, 503);
  try {
    const actor = await billingActor();
    const [consent] = await prisma.$queryRaw<{ consentId: string }[]>`
      SELECT "consentId" FROM public."TruvernAutoPurchaseConsent"
      WHERE "organizationId" = ${actor.organizationId} AND active AND enabled
    `;
    return json({ consentId: consent?.consentId ?? null });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  if (process.env.VERCEL_ENV === "preview") return json({ error: "Auto-purchase is unavailable." }, 503);
  const input = command.safeParse(await request.json().catch(() => null));
  if (!input.success) return json({ error: "Invalid auto-purchase request or missing consent terms." }, 400);
  if (input.data.action !== "revoke" && (!autoPurchaseEnabled() || !stripe)) {
    return json({ error: "Auto-purchase is unavailable." }, 503);
  }

  try {
    const origin = trustedOrigin();
    if (request.headers.get("origin") !== origin) return json({ error: "Untrusted billing origin." }, 403);
    const actor = await billingActor();
    const action = input.data;
    if (action.action === "revoke") {
      const revoked = await prisma.$transaction((tx) =>
        revokeAutoPurchaseConsent(tx, actor, actor.organizationId, action.consentId));
      return revoked ? json({ revoked: true }) : json({ error: "Active authorization not found." }, 404);
    }
    if (action.action === "begin") {
      return json({ url: await beginStripeAutoPurchaseSetup(stripe, actor.organizationId, actor.userId, origin) });
    }
    return json({ consentId: await finishAutoPurchaseSetup(stripe, actor, action.sessionId) });
  } catch (error) { return failure(error); }
}
