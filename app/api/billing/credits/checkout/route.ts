import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getGovernanceActor, hasGovernanceCapability } from "@/lib/auth/truvern-governance";
import { governanceAuthErrorResponse } from "@/lib/auth/governance-auth-errors";
import Stripe from "stripe";

import { stripe } from "@/lib/stripe";
import { requireDbOrganization } from "@/lib/org-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const CREDIT_PACKS = {
  starter: {
    key: "starter",
    name: "Starter",
    credits: 5,
    envPriceKey: "STRIPE_PRICE_TRUVERN_CREDITS_STARTER",
  },
  growth: {
    key: "growth",
    name: "Growth",
    credits: 20,
    envPriceKey: "STRIPE_PRICE_TRUVERN_CREDITS_GROWTH",
  },
  scale: {
    key: "scale",
    name: "Scale",
    credits: 100,
    envPriceKey: "STRIPE_PRICE_TRUVERN_CREDITS_SCALE",
  },
  certification: {
    key: "certification",
    name: "Purchase Certification",
    credits: 1,
    envPriceKey: "STRIPE_PRICE_TRUVERN_CREDITS_CERTIFICATION",
  },
} as const;

type PackKey = keyof typeof CREDIT_PACKS;

function safeBaseUrl() {
  const envUrl =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL ||
    process.env.VERCEL_URL;

  if (envUrl) {
    return envUrl.startsWith("http") ? envUrl : `https://${envUrl}`;
  }

  return "http://localhost:3000";
}

function isPackKey(value: string): value is PackKey {
  return Object.hasOwn(CREDIT_PACKS, value);
}

export async function POST(req: Request) {
  if (process.env.VERCEL_ENV === "preview") {
    return NextResponse.json(
      {
        ok: false,
        error: "TRUVERN_PREVIEW_CHECKOUT_DISABLED",
      },
      { status: 503 },
    );
  }

  const { userId } = await auth();

  if (!userId) {
    return NextResponse.json(
      {
        ok: false,
        error: "Unauthorized",
      },
      { status: 401 },
    );
  }

  const org = await requireDbOrganization();

  if (!("id" in org)) {
    return NextResponse.json(
      {
        ok: false,
        error: "Select an organization before purchasing credits.",
      },
      { status: 400 },
    );
  }

  try {
    const actor = await getGovernanceActor();
    if (actor.userId !== userId || actor.organizationId !== org.id || !hasGovernanceCapability(actor, "billing.manage")) {
      return NextResponse.json({ ok: false, error: "Billing authority required." }, { status: 403 });
    }
  } catch (error) {
    const authorizationFailure = governanceAuthErrorResponse(error);
    if (authorizationFailure) return authorizationFailure;
    throw error;
  }

  let body: unknown;

  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const requestedPack = (body as { pack?: unknown })?.pack;
  const packKey = typeof requestedPack === "string" ? requestedPack.toLowerCase() : "";

  const rawReturnTo = String(
    (body as { returnTo?: unknown })?.returnTo || "",
  ).trim();

  const returnTo =
    rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") && !rawReturnTo.includes("\\")
      ? rawReturnTo
      : "/review-desk";

  if (!isPackKey(packKey)) {
    return NextResponse.json(
      {
        ok: false,
        error: "Invalid credit pack.",
        allowedPacks: Object.keys(CREDIT_PACKS),
      },
      { status: 400 },
    );
  }

  const pack = CREDIT_PACKS[packKey];
  const priceId = process.env[pack.envPriceKey];

  if (!priceId) {
    return NextResponse.json(
      {
        ok: false,
        error: "Stripe price is not configured.",
        missingEnv: pack.envPriceKey,
      },
      { status: 503 },
    );
  }

  if (!stripe) {
    return NextResponse.json(
      {
        ok: false,
        error: "Stripe client is unavailable.",
      },
      { status: 503 },
    );
  }

  const origin = safeBaseUrl();

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",

      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],

      success_url: `${origin}/billing/credits?purchase=success&pack=${pack.key}&returnTo=${encodeURIComponent(returnTo)}`,

      cancel_url: `${origin}/billing/credits?purchase=cancelled&pack=${pack.key}&returnTo=${encodeURIComponent(returnTo)}`,

      client_reference_id: String(org.id),

      metadata: {
        userId,
        orgId: String(org.id),
        organizationId: String(org.id),
        organizationName: org.name || "",
        packKey: pack.key,
        packName: pack.name,
        credits: String(pack.credits),
        ledgerReason: "credit_pack_purchase",
        returnTo,
      },
    });

    return NextResponse.json({
      ok: true,
      url: session.url,
    });
  } catch (error) {
    const message =
      error instanceof Stripe.errors.StripeError
        ? error.message
        : "Failed to create checkout session.";

    return NextResponse.json(
      {
        ok: false,
        error: message,
      },
      { status: 500 },
    );
  }
}


