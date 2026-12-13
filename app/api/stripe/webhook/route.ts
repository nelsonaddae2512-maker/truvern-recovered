import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import type Stripe from "stripe";

import { stripe } from "@/lib/stripe";
import { insertStripeCreditPurchase, StripeCheckoutPostingConflict } from "@/lib/repositories/stripe-credit-purchase-repository";
import { StripeCheckoutVerificationError, verifyPaidStripeCreditCheckout } from "@/lib/services/verified-stripe-credit-checkout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST(req: Request) {
  if (process.env.VERCEL_ENV === "preview") {
    return NextResponse.json({ ok: false, error: "TRUVERN_PREVIEW_STRIPE_WEBHOOK_DISABLED" }, { status: 503 });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return NextResponse.json({ ok: false, error: "STRIPE_WEBHOOK_SECRET is not configured." }, { status: 503 });
  }
  if (!stripe) return NextResponse.json({ ok: false, error: "Stripe is unavailable." }, { status: 503 });

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ ok: false, error: "Missing Stripe signature." }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(await req.text(), signature, webhookSecret);
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid Stripe webhook signature." }, { status: 400 });
  }

  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") {
    return NextResponse.json({ ok: true });
  }

  const session = event.data.object;
  if (session.payment_status !== "paid") {
    return NextResponse.json({ ok: true, skipped: true, reason: "Checkout payment is not paid." });
  }

  try {
    const purchase = await verifyPaidStripeCreditCheckout(stripe, session, event.livemode);
    const inserted = await insertStripeCreditPurchase(purchase);
    if (inserted === 1) {
      revalidatePath("/billing/credits");
      revalidatePath("/review-desk");
    } else if (inserted !== 0) {
      throw new Error("STRIPE_CREDIT_INSERT_COUNT_CONFLICT");
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof StripeCheckoutVerificationError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
    }
    if (error instanceof StripeCheckoutPostingConflict) {
      return NextResponse.json({ ok: false, error: "Checkout payment ownership or identity conflicts." }, { status: 409 });
    }
    return NextResponse.json({ ok: false, error: "Webhook processing failed." }, { status: 500 });
  }
}
