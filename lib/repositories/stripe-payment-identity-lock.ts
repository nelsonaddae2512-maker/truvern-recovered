import "server-only";
import type { ReviewCreditTransaction } from "@/lib/repositories/review-credit-ledger-repository";

// Take the organization credit lock before this shared checkout and
// auto-purchase lock so both writers can enforce payment uniqueness.
export async function acquireStripePaymentIdentityLock(
  tx: ReviewCreditTransaction,
  paymentIntentId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1414682181::int, hashtext(${paymentIntentId})::int)`;
}
