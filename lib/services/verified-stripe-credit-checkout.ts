import "server-only";
import type Stripe from "stripe";

const CREDIT_PACKS = {
  starter: { name: "Starter", credits: 5, amount: 325000, priceEnv: "STRIPE_PRICE_TRUVERN_CREDITS_STARTER" },
  growth: { name: "Growth", credits: 20, amount: 1150000, priceEnv: "STRIPE_PRICE_TRUVERN_CREDITS_GROWTH" },
  scale: { name: "Scale", credits: 100, amount: 5000000, priceEnv: "STRIPE_PRICE_TRUVERN_CREDITS_SCALE" },
  certification: { name: "Purchase Certification", credits: 1, amount: null, priceEnv: "STRIPE_PRICE_TRUVERN_CREDITS_CERTIFICATION" },
} as const;
type PackKey = keyof typeof CREDIT_PACKS;

export class StripeCheckoutVerificationError extends Error {}

function invalid(message: string): never {
  throw new StripeCheckoutVerificationError(message);
}

function reference(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
  return undefined;
}

function checkoutMetadata(session: Stripe.Checkout.Session) {
  const data = session.metadata;
  if (!data || data.ledgerReason !== "credit_pack_purchase") invalid("Checkout purchase metadata is missing.");
  const packKey = data.packKey;
  if (typeof packKey !== "string" || !Object.hasOwn(CREDIT_PACKS, packKey)) {
    invalid("Unsupported checkout credit pack.");
  }
  const pack = CREDIT_PACKS[packKey as PackKey];
  const organizationId = Number(data.organizationId);
  if (
    typeof data.organizationId !== "string" || !/^[1-9][0-9]{0,9}$/.test(data.organizationId) ||
    organizationId > 2147483647 || data.orgId !== data.organizationId ||
    session.client_reference_id !== data.organizationId || typeof data.userId !== "string" ||
    !/^user_[A-Za-z0-9_-]{1,251}$/.test(data.userId) ||
    data.packName !== pack.name || data.credits !== String(pack.credits)
  ) invalid("Checkout purchase metadata is inconsistent.");
  return { data, pack, packKey, organizationId };
}

export async function verifyPaidStripeCreditCheckout(
  stripe: Pick<Stripe, "checkout" | "prices">,
  eventSession: Stripe.Checkout.Session,
  liveMode: boolean,
) {
  const sessionId = eventSession.id;
  const paymentIntentId = reference(eventSession.payment_intent);
  if (
    eventSession.object !== "checkout.session" || typeof sessionId !== "string" ||
    !/^cs_(?:test|live)_[A-Za-z0-9]{1,240}$/.test(sessionId) ||
    !paymentIntentId || !/^pi_[A-Za-z0-9]{1,250}$/.test(paymentIntentId) ||
    eventSession.mode !== "payment" || eventSession.status !== "complete" ||
    eventSession.payment_status !== "paid" || eventSession.livemode !== liveMode ||
    sessionId.startsWith("cs_live_") !== liveMode
  ) invalid("Invalid paid checkout identity.");

  const { data, pack, packKey, organizationId } = checkoutMetadata(eventSession);
  const configuredPriceId = process.env[pack.priceEnv];
  if (!configuredPriceId) throw new Error("Checkout price verification is unavailable.");

  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["payment_intent", "line_items"],
  });
  const verified = checkoutMetadata(session);
  if (
    session.object !== "checkout.session" || session.id !== sessionId ||
    session.mode !== "payment" || session.status !== "complete" ||
    session.payment_status !== "paid" || session.livemode !== liveMode ||
    verified.organizationId !== organizationId || verified.data.userId !== data.userId ||
    verified.packKey !== packKey || reference(session.payment_intent) !== paymentIntentId
  ) invalid("Verified checkout identity does not match the event.");

  const intent = session.payment_intent;
  const items = session.line_items;
  const item = items?.data[0];
  const price = item?.price;
  const amount = pack.amount ?? price?.unit_amount;
  const currency = pack.amount === null ? price?.currency : "usd";
  if (
    !items || items.has_more !== false || items.data.length !== 1 || !item ||
    !price || typeof price.id !== "string" || !/^price_[A-Za-z0-9_]+$/.test(price.id) ||
    price.type !== "one_time" || price.livemode !== liveMode || item.quantity !== 1 ||
    typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 ||
    typeof currency !== "string" || !/^[a-z]{3}$/.test(currency) ||
    price.unit_amount !== amount || price.currency !== currency ||
    item.currency !== currency || item.amount_subtotal !== amount || item.amount_total !== amount ||
    eventSession.amount_subtotal !== amount || eventSession.amount_total !== amount || eventSession.currency !== currency ||
    session.amount_subtotal !== amount || session.amount_total !== amount || session.currency !== currency ||
    !intent || typeof intent === "string" || intent.object !== "payment_intent" ||
    intent.livemode !== liveMode || intent.status !== "succeeded" || intent.currency !== currency ||
    intent.amount !== amount || intent.amount_received !== amount
  ) invalid("Verified checkout payment or amount does not match the credit pack.");

  if (price.id !== configuredPriceId) {
    // A historical commercial Price may be inactive. Its paid session still
    // has to name the configured product and match the canonical terms.
    if (pack.amount === null) invalid("Certification checkout price does not match the configured price.");
    const configuredPrice = await stripe.prices.retrieve(configuredPriceId);
    const product = reference(price.product);
    if (
      !product || !/^prod_[A-Za-z0-9_]+$/.test(product) ||
      configuredPrice.id !== configuredPriceId || configuredPrice.livemode !== liveMode ||
      configuredPrice.type !== "one_time" || reference(configuredPrice.product) !== product
    ) invalid("Checkout price does not belong to the configured pack product.");
  }

  return {
    organizationId, userId: data.userId, eventKey: `stripe:checkout:${sessionId}`,
    credits: pack.credits, note: `Purchased ${pack.credits} Truvern credits via Stripe Checkout.`,
    verifiedCheckout: true as const,
    metadataJson: JSON.stringify({
      source: "stripe_checkout", stripeSessionId: sessionId, stripePaymentIntentId: paymentIntentId,
      userId: data.userId, packKey, packName: pack.name, credits: pack.credits,
      stripePriceId: price.id, amountMinor: amount, currency,
    }),
  };
}
