import "server-only";
import type Stripe from "stripe";
import prisma from "@/lib/prisma";
import {
  type AutoPurchasePaymentObservation,
  type AutoPurchasePaymentProvider,
  type AutoPurchasePaymentRequest,
} from "@/lib/services/auto-purchase-payment-integration";
import { AUTO_PURCHASE_POLICY as policy } from "@/lib/services/auto-purchase-policy";

function stripeReference(value: string | { id: string } | null): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

export class AutoPurchaseBillingError extends Error {}

export async function requireStripeBillingCustomer(organizationId: number): Promise<string> {
  const bindings = await prisma.subscription.findMany({
    where: { organizationId, paymentSource: "STRIPE", stripeCustomerId: { not: null } },
    select: { stripeCustomerId: true },
    take: 2,
  });
  const customer = bindings[0]?.stripeCustomerId;
  if (bindings.length !== 1 || !customer || !/^cus_[a-zA-Z0-9]+$/.test(customer)) {
    throw new AutoPurchaseBillingError("A unique Stripe billing customer is required.");
  }
  return customer;
}

function setupMetadata(organizationId: number, userId: string) {
  return {
    source: "truvern_auto_purchase_consent",
    organizationId: String(organizationId),
    authorizedByUserId: userId,
    policyVersion: policy.version,
  };
}

function mirrors(actual: Stripe.Metadata | null, expected: Record<string, string>): boolean {
  return actual !== null && Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export async function beginStripeAutoPurchaseSetup(
  stripe: Stripe, organizationId: number, userId: string, origin: string,
): Promise<string> {
  const customer = await requireStripeBillingCustomer(organizationId);
  const metadata = setupMetadata(organizationId, userId);
  const session = await stripe.checkout.sessions.create({
    mode: "setup", currency: policy.currency, customer, payment_method_types: ["card"],
    client_reference_id: String(organizationId), metadata,
    setup_intent_data: { metadata },
    success_url: `${origin}/billing/credits?autoPurchaseSetup={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/billing/credits`,
  });
  if (!session.url) throw new AutoPurchaseBillingError("Stripe setup is unavailable.");
  const destination = new URL(session.url);
  if (destination.protocol !== "https:" || destination.host !== "checkout.stripe.com" ||
      destination.username || destination.password) {
    throw new AutoPurchaseBillingError("Stripe setup returned an invalid destination.");
  }
  return destination.href;
}

export async function verifyStripeAutoPurchaseSetup(
  stripe: Stripe, organizationId: number, userId: string, sessionId: string,
): Promise<string> {
  const customer = await requireStripeBillingCustomer(organizationId);
  const expected = setupMetadata(organizationId, userId);
  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["setup_intent.payment_method"],
  });
  const intent = session.setup_intent;
  if (session.id !== sessionId || session.mode !== "setup" || session.status !== "complete" ||
      session.client_reference_id !== String(organizationId) ||
      stripeReference(session.customer) !== customer || !mirrors(session.metadata, expected) ||
      !intent || typeof intent === "string" || intent.status !== "succeeded" || intent.usage !== "off_session" ||
      intent.livemode !== session.livemode || stripeReference(intent.customer) !== customer ||
      !mirrors(intent.metadata, expected)) {
    throw new AutoPurchaseBillingError("Stripe setup does not match this billing authorization.");
  }
  const method = intent.payment_method;
  if (!method || typeof method === "string" || method.type !== "card" ||
      stripeReference(method.customer) !== customer || method.livemode !== session.livemode ||
      !/^pm_[A-Za-z0-9]+$/.test(method.id)) {
    throw new AutoPurchaseBillingError("Stripe setup does not contain an eligible payment method.");
  }
  return method.id;
}

function purchaseMetadata(request: AutoPurchasePaymentRequest) {
  return {
    source: "truvern_auto_purchase",
    organizationId: String(request.organizationId),
    consentId: request.consentId,
    claimId: request.claimId,
    idempotencyKey: request.idempotencyKey,
    policyVersion: request.policyVersion,
    packKey: request.packKey,
    credits: String(request.credits),
  };
}

function observe(
  intent: Stripe.PaymentIntent, customer: string, request: AutoPurchasePaymentRequest,
): AutoPurchasePaymentObservation {
  if (stripeReference(intent.customer) !== customer ||
      stripeReference(intent.payment_method) !== request.paymentMethodReference ||
      intent.amount !== request.amountMinor || intent.currency !== request.currency ||
      !mirrors(intent.metadata, purchaseMetadata(request))) {
    throw new AutoPurchaseBillingError("PaymentIntent does not match the auto-purchase authorization.");
  }
  if (intent.status === "succeeded" && intent.amount_received === request.amountMinor) {
    return { ...request, status: "PAID", paymentReference: intent.id };
  }
  if (intent.status === "canceled" && intent.amount_received === 0) {
    return { ...request, status: "FAILED" };
  }
  return { ...request, status: "UNKNOWN" };
}

export function stripeAutoPurchaseProvider(stripe: Stripe): AutoPurchasePaymentProvider {
  return {
    async dispatch(request) {
      const customer = await requireStripeBillingCustomer(request.organizationId);
      const method = await stripe.paymentMethods.retrieve(request.paymentMethodReference);
      if (method.id !== request.paymentMethodReference || method.type !== "card" ||
          stripeReference(method.customer) !== customer) {
        throw new AutoPurchaseBillingError("Payment method ownership does not match the Stripe customer.");
      }
      const intent = await stripe.paymentIntents.create({
        amount: request.amountMinor, currency: request.currency, customer,
        payment_method: method.id, confirm: true, off_session: true, payment_method_types: ["card"],
        metadata: purchaseMetadata(request),
      }, { idempotencyKey: request.idempotencyKey });
      return observe(intent, customer, request);
    },
    async lookup(request) {
      const customer = await requireStripeBillingCustomer(request.organizationId);
      const intents = await stripe.paymentIntents.search({
        query: `customer:'${customer}' AND metadata['source']:'truvern_auto_purchase' AND metadata['claimId']:'${request.claimId}'`,
        limit: 2,
      });
      if (intents.has_more || intents.data.length > 1) {
        throw new AutoPurchaseBillingError("Multiple Stripe PaymentIntents matched one auto-purchase claim.");
      }
      // Stripe search is eventually consistent. Absence leaves the claim
      // unresolved and never authorizes a new charge.
      return intents.data.length ? observe(intents.data[0], customer, request) : null;
    },
  };
}
