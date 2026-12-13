import { spawnSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { OrgRole, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { configureIntegrationEnvironment } from "../support/integration/environment";
import { connectIntegrationDatabase, disconnectIntegrationDatabase, getIntegrationPrisma } from "../support/integration/database";

const provider = vi.hoisted(() => ({
  actor: { userId: "", orgId: "" },
  setups: new Map<string, any>(), intents: new Map<string, any>(),
  dispatches: [] as any[], checkoutCreates: [] as any[],
  interrupt: false, failMethodOwnership: false, outbound: 0,
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ ...provider.actor }), currentUser: async () => null,
  clerkClient: async () => ({
    users: { getUser: async () => ({ emailAddresses: [], privateMetadata: {} }) },
    organizations: {
      getOrganizationMembershipList: async () => ({ data: [{ organization: { id: provider.actor.orgId },
        publicUserData: { userId: provider.actor.userId }, role: "org:member" }] }),
      getOrganization: async ({ organizationId }: { organizationId: string }) =>
        ({ id: organizationId, name: "Fixture", createdBy: null }),
    },
  }),
}));
vi.mock("@/lib/stripe", () => ({
  stripe: {
    checkout: { sessions: {
      create: async (input: any) => {
        provider.checkoutCreates.push(input);
        const id = `cs_test_${randomUUID().replaceAll("-", "")}`;
        provider.setups.set(id, {
          ...input, id, status: "complete", livemode: false,
          setup_intent: { status: "succeeded", usage: "off_session", livemode: false,
            metadata: input.setup_intent_data.metadata, customer: input.customer,
            payment_method: { id: `pm_${input.customer.slice(4)}`, type: "card", customer: input.customer, livemode: false } },
        });
        return { id, url: `https://checkout.stripe.com/${id}` };
      },
      retrieve: async (id: string) => structuredClone(provider.setups.get(id)),
    } },
    paymentMethods: { retrieve: async (id: string) => ({
      id, type: "card", customer: provider.failMethodOwnership ? "cus_foreign" : `cus_${id.slice(3)}`,
    }) },
    paymentIntents: {
      create: async (input: any, options: any) => {
        provider.dispatches.push({ input, options });
        const intent = { ...input, id: `pi_${randomUUID().replaceAll("-", "")}`,
          status: "succeeded", amount_received: input.amount };
        provider.intents.set(input.metadata.claimId, intent);
        if (provider.interrupt) throw new Error("Simulated lost Stripe response");
        return intent;
      },
      search: async ({ query }: { query: string }) => {
        const id = /metadata\['claimId'\]:'([^']+)'/.exec(query)?.[1];
        const intent = id && provider.intents.get(id);
        return { has_more: false, data: intent ? [structuredClone(intent)] : [] };
      },
    },
  },
}));

const migration = "20261211000000_truvern_auto_purchase";
const sqlPath = `prisma/migrations/${migration}/migration.sql`;
const origin = "https://truvern-fixture.example.invalid";
const cronSecret = "isolated-auto-purchase-fixture";
const suffix = randomUUID().replaceAll("-", "");
let id = randomInt(160_000_000, 1_900_000_000);
let db: PrismaClient;
let migrateHash = "";
let migrationAttempted = false;
let originalCatalog: unknown;
let originalLedgerSequence: { value: string; called: boolean };
let planId: number;
let createdPlan = false;
let cleaned = false;
let billing: typeof import("@/app/api/billing/credits/auto-purchase/route");
let worker: typeof import("@/app/api/cron/auto-purchase/route").GET;
let reserve: typeof import("@/lib/services/review-credit-ledger-service").reserveReviewCredits;
let insertCheckout: typeof import("@/lib/repositories/stripe-credit-purchase-repository").insertStripeCreditPurchase;
const terms = { policyVersion: "TRUVERN_STARTER_V1", packKey: "starter", credits: 5,
  amountMinor: 325000, currency: "usd", threshold: 2 };
type Tenant = { organizationId: number; userId: number; clerkId: string; clerkOrg: string; customer: string };
const tenants: Tenant[] = [];

async function sequence() {
  const [value] = await db.$queryRaw<{ value: string; called: boolean }[]>`
    SELECT last_value::text AS value, is_called AS called FROM public."TruvernCreditLedgerEntry_id_seq"
  `;
  return value;
}

async function catalog() {
  const relations = await db.$queryRaw`
    SELECT c.oid::text, c.relname, c.relkind, c.relowner::text, c.relacl::text,
      (SELECT jsonb_agg(pg_get_constraintdef(co.oid) ORDER BY co.conname)
       FROM pg_constraint co WHERE co.conrelid = c.oid) AS constraints,
      (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid)
       FROM pg_index i WHERE i.indrelid = c.oid) AS indexes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' ORDER BY c.relname
  `;
  const sequences = await db.$queryRaw`
    SELECT to_jsonb(s) FROM pg_sequences s WHERE schemaname = 'public' ORDER BY sequencename
  `;
  return { relations, sequences };
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== "test" || process.env.TRUVERN_NATIVE_TEST_CLUSTER_ID !== "7714572226067677512" ||
      process.env.TRUVERN_INTEGRATED_AUTO_PURCHASE_FIXTURE !== "1" ||
      [".env", ".env.local", ".env.test", ".env.test.local"].some((name) => existsSync(name))) {
    throw new Error("An authenticated isolated migration fixture is required");
  }
  const { identity } = configureIntegrationEnvironment();
  await connectIntegrationDatabase(identity);
  db = getIntegrationPrisma();
  originalCatalog = await catalog();
  originalLedgerSequence = await sequence();
  const [preflight] = await db.$queryRaw<{ count: number; absent: boolean }[]>`
    SELECT (SELECT count(*)::int FROM public."_prisma_migrations") AS count,
      to_regclass('public."TruvernAutoPurchaseConsent"') IS NULL
        AND to_regclass('public."TruvernAutoPurchaseClaim"') IS NULL AS absent
  `;
  expect(preflight).toEqual({ count: 14, absent: true });
  migrateHash = createHash("sha256").update(readFileSync(sqlPath)).digest("hex");
  expect(migrateHash).toBe(process.env.TRUVERN_INTEGRATED_MIGRATION_SHA256);
  migrationAttempted = true;
  const result = spawnSync(process.execPath, [
    "node_modules/prisma/build/index.js", "migrate", "deploy", "--schema=prisma/schema.prisma",
  ], { encoding: "utf8", timeout: 45_000, env: {
    ...process.env, CHECKPOINT_DISABLE: "1", DO_NOT_TRACK: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1",
  } });
  console.info(`INTEGRATED_PRISMA_MIGRATE_DEPLOY_EXIT=${result.status}`);
  console.info(result.stdout);
  if (result.stderr) console.error(result.stderr);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(migration);

  vi.stubGlobal("fetch", async () => { provider.outbound++; throw new Error("External request blocked"); });
  vi.stubEnv("TRUVERN_AUTO_PURCHASE_ENABLED", "1");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  vi.stubEnv("CRON_SECRET", cronSecret);
  ({ reserveReviewCredits: reserve } = await import("@/lib/services/review-credit-ledger-service"));
  ({ insertStripeCreditPurchase: insertCheckout } = await import("@/lib/repositories/stripe-credit-purchase-repository"));
  billing = await import("@/app/api/billing/credits/auto-purchase/route");
  ({ GET: worker } = await import("@/app/api/cron/auto-purchase/route"));
  const existing = await db.billingPlan.findFirst({ select: { id: true } });
  if (existing) planId = existing.id;
  else {
    planId = id++;
    await db.billingPlan.create({ data: { id: planId, tier: "PRO", name: suffix } });
    createdPlan = true;
  }
}, 60_000);

async function createTenant(role: OrgRole = "OWNER", balance = 3): Promise<Tenant> {
  const organizationId = id++;
  const userId = id++;
  const clerkId = `user_${suffix}${userId}`;
  const clerkOrg = `org_${suffix}${organizationId}`;
  const customer = `cus_${suffix}${organizationId}`;
  await db.$transaction(async (tx) => {
    await tx.organization.create({ data: { id: organizationId, clerkOrgId: clerkOrg,
      name: `${suffix}-${organizationId}`, slug: `${suffix}-${organizationId}`, planTier: "PRO" } });
    await tx.user.create({ data: { id: userId, clerkId, email: `${clerkId}@example.invalid`, organizationId } });
    await tx.orgMembership.create({ data: { id: id++, userId, organizationId, role } });
    await tx.subscription.create({ data: { id: id++, organizationId, planId, paymentSource: "STRIPE", stripeCustomerId: customer } });
    if (balance) await tx.truvernCreditLedgerEntry.create({ data: {
      id: id++, organizationId, entryType: "GRANT", fundingSource: "PREPAID_CREDITS",
      status: "POSTED", quantity: balance, availableDelta: balance, eventKey: `grant:${suffix}:${organizationId}`,
    } });
  });
  const result = { organizationId, userId, clerkId, clerkOrg, customer };
  tenants.push(result);
  return result;
}

function select(f: Tenant) { provider.actor = { userId: f.clerkId, orgId: f.clerkOrg }; }
function request(body: object, requestOrigin = origin) {
  return new Request(`${origin}/api/billing/credits/auto-purchase`, { method: "POST",
    headers: { origin: requestOrigin, "content-type": "application/json" }, body: JSON.stringify(body) });
}
function run(secret = cronSecret) {
  return worker(new Request(`${origin}/api/cron/auto-purchase`, { headers: { authorization: `Bearer ${secret}` } }));
}
async function setup(f: Tenant) {
  select(f);
  const reply = await billing.POST(request({ action: "begin", accept: true, terms }));
  expect(reply.status).toBe(200);
  const { url } = await reply.json();
  return new URL(url).pathname.slice(1);
}
async function enable(f: Tenant) {
  const sessionId = await setup(f);
  const response = await billing.POST(request({ action: "finish", sessionId }));
  expect(response.status).toBe(200);
  const { consentId } = await response.json();
  return { sessionId, consentId };
}
async function creditRows(f: Tenant) {
  return db.truvernCreditLedgerEntry.findMany({ where: { organizationId: f.organizationId, entryType: "PURCHASE" } });
}

test("IA01 Prisma deploy records the exact migration and enforces the persistent constraints", async () => {
  const [record] = await db.$queryRaw<{ checksum: string; applied: boolean }[]>`
    SELECT checksum, (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied
    FROM public."_prisma_migrations" WHERE migration_name = ${migration}
  `;
  expect(record).toEqual({ checksum: migrateHash, applied: true });
  const names = await db.$queryRaw<{ indexname: string; indexdef: string }[]>`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'
      AND tablename IN ('TruvernAutoPurchaseConsent', 'TruvernAutoPurchaseClaim')
  `;
  expect(names).toEqual(expect.arrayContaining([
    expect.objectContaining({ indexname: "TruvernAutoPurchaseConsent_active_org", indexdef: expect.stringContaining("WHERE active") }),
    expect.objectContaining({ indexname: "TruvernAutoPurchaseClaim_unresolved_org", indexdef: expect.stringContaining("UNKNOWN") }),
    expect.objectContaining({ indexname: "TruvernAutoPurchaseConsent_stripeSetupSessionId_key", indexdef: expect.stringContaining("UNIQUE") }),
  ]));
  const [constraints] = await db.$queryRaw<{ guarded: boolean }[]>`
    SELECT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'public."TruvernAutoPurchaseConsent"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%325000%') AS guarded
  `;
  expect(constraints.guarded).toBe(true);
});

test("IA02 Billing entry point records Stripe setup consent without charging above the threshold", async () => {
  const tenant = await createTenant();
  const { consentId, sessionId } = await enable(tenant);
  expect(provider.checkoutCreates.at(-1)).toMatchObject({ mode: "setup", customer: tenant.customer,
    setup_intent_data: { metadata: { policyVersion: terms.policyVersion } } });
  expect(await (await billing.GET()).json()).toEqual({ consentId });
  expect(await (await billing.POST(request({ action: "finish", sessionId }))).json()).toEqual({ consentId });
  expect((await run("invalid")).status).toBe(401);
  await run();
  expect(provider.dispatches).toHaveLength(0);
  expect(await creditRows(tenant)).toEqual([]);
});

test("IA03 Invalid consent terms origin and cross-tenant setup cannot activate authorization", async () => {
  const owner = await createTenant();
  const viewer = await createTenant("VIEWER");
  const sessionId = await setup(owner);
  expect((await billing.POST(request({ action: "begin", accept: false, terms }))).status).toBe(400);
  expect((await billing.POST(request({ action: "begin", accept: true, terms }, "https://foreign.invalid"))).status).toBe(403);
  select(viewer);
  expect((await billing.POST(request({ action: "begin", accept: true, terms }))).status).toBe(403);
  const unrelated = await createTenant();
  select(unrelated);
  expect((await billing.POST(request({ action: "finish", sessionId }))).status).toBe(409);
  expect(await (await billing.GET()).json()).toEqual({ consentId: null });
});

test("IA04 Committed managed reservation triggers one canonical Starter settlement across concurrent workers", async () => {
  const org = await createTenant();
  await enable(org);
  const context = { organizationId: org.organizationId, assignmentId: id++, reviewRequestId: id++, vendorId: id++ };
  const attempt = await db.$transaction((tx) => reserve(tx, {
    ...context, actorUserId: org.clerkId, cost: 1, source: "application_integration_fixture",
  }));
  expect(attempt.ok).toBe(true);

  const mark = provider.dispatches.length;
  const retried = await Promise.all([run(), run()]);
  expect(retried.map((reply) => reply.status)).toEqual([200, 200]);
  const calls = provider.dispatches.slice(mark);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ input: { amount: 325000, currency: "usd", customer: org.customer,
    off_session: true, confirm: true, metadata: { packKey: "starter", credits: "5" } },
    options: { idempotencyKey: expect.stringMatching(/^truvern:auto-purchase:/) } });
  const rows = await creditRows(org);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ availableDelta: 5, reservedDelta: 0, consumedDelta: 0, status: "POSTED" });
});

test("IA05 Lost dispatch response reconciles once through the cron entry point", async () => {
  const org = await createTenant("OWNER", 2);
  await enable(org);
  const initial = provider.dispatches.length;
  provider.interrupt = true;
  try { expect(await (await run()).json()).toMatchObject({ unresolved: 1 }); }
  finally { provider.interrupt = false; }
  expect(await creditRows(org)).toEqual([]);
  expect(await (await run()).json()).toMatchObject({ credited: 1 });
  expect(provider.dispatches.length).toBe(initial + 1);
  expect(await creditRows(org)).toHaveLength(1);
});

test("IA06 Revoked consent blocks the cron worker and cannot be restored from an old Stripe setup", async () => {
  const org = await createTenant("ADMIN", 2);
  const { consentId, sessionId } = await enable(org);
  expect((await billing.POST(request({ action: "revoke", consentId }))).status).toBe(200);
  expect((await billing.POST(request({ action: "finish", sessionId }))).status).toBe(409);
  const mark = provider.dispatches.length;
  expect((await run()).status).toBe(200);
  expect(provider.dispatches.length).toBe(mark);
  expect(await creditRows(org)).toEqual([]);
});

test("IA07 Auto-purchase settlement and checkout ledger writer share the payment identity boundary", async () => {
  const org = await createTenant("OWNER", 2);
  const checkoutOrg = await createTenant();
  await enable(org);
  provider.interrupt = true;
  try { await run(); } finally { provider.interrupt = false; }
  const intent = [...provider.intents.values()].find((row) => row.customer === org.customer);
  expect(intent).toBeDefined();
  const session = `cs_test_${suffix}`;
  const checkoutInput = { organizationId: checkoutOrg.organizationId, userId: checkoutOrg.clerkId,
    eventKey: `stripe:checkout:${session}`, credits: 5, note: "Integrated checkout payment identity fixture",
    verifiedCheckout: true as const, metadataJson: JSON.stringify({
      source: "stripe_checkout", stripeSessionId: session, stripePaymentIntentId: intent.id,
      userId: checkoutOrg.clerkId, packKey: "starter", packName: "Starter", credits: 5,
      stripePriceId: "price_fixture_starter", amountMinor: 325000, currency: "usd",
    }),
  };
  const outcomes = await Promise.allSettled([run(), insertCheckout(checkoutInput)]);
  expect(outcomes[0].status).toBe("fulfilled");
  const grants = [...await creditRows(org), ...await creditRows(checkoutOrg)];
  expect(grants).toHaveLength(1);
  expect(grants[0]).toMatchObject({ availableDelta: 5 });
  if (grants[0].organizationId === org.organizationId) expect(outcomes[1].status).toBe("rejected");
  else expect(outcomes[1]).toEqual({ status: "fulfilled", value: 1 });
});

async function cleanup() {
  if (cleaned || !db) return;
  const organizations = tenants.map((org) => org.organizationId);
  const users = tenants.map((org) => org.userId);
  await db.$transaction(async (tx) => {
    if (migrationAttempted) {
      const history = await tx.$queryRaw<{ checksum: string }[]>`
        SELECT checksum FROM public."_prisma_migrations" WHERE migration_name = ${migration}
      `;
      const [objects] = await tx.$queryRaw<{ consent: boolean; claim: boolean }[]>`
        SELECT to_regclass('public."TruvernAutoPurchaseConsent"') IS NOT NULL AS consent,
          to_regclass('public."TruvernAutoPurchaseClaim"') IS NOT NULL AS claim
      `;
      if (history.length > 1 || history.some((row) => row.checksum !== migrateHash) ||
          (!history.length && (objects.consent || objects.claim))) {
        throw new Error("Unexpected migration identity during cleanup");
      }
      if (objects.claim) await tx.$executeRaw`DROP TABLE public."TruvernAutoPurchaseClaim"`;
      if (objects.consent) await tx.$executeRaw`DROP TABLE public."TruvernAutoPurchaseConsent"`;
      await tx.$executeRaw`DELETE FROM public."_prisma_migrations"
        WHERE migration_name = ${migration} AND checksum = ${migrateHash}`;
    }
    await tx.truvernCreditLedgerEntry.deleteMany({ where: { organizationId: { in: organizations } } });
    await tx.subscription.deleteMany({ where: { organizationId: { in: organizations } } });
    await tx.orgMembership.deleteMany({ where: { organizationId: { in: organizations }, userId: { in: users } } });
    await tx.user.deleteMany({ where: { id: { in: users }, clerkId: { startsWith: `user_${suffix}` } } });
    await tx.organization.deleteMany({ where: { id: { in: organizations }, slug: { startsWith: suffix } } });
    if (createdPlan) await tx.billingPlan.delete({ where: { id: planId } });
  });
  const current = await sequence();
  if (current.value !== originalLedgerSequence.value || current.called !== originalLedgerSequence.called) {
    await db.$queryRaw`SELECT setval('public."TruvernCreditLedgerEntry_id_seq"'::regclass,
      ${originalLedgerSequence.value}::bigint, ${originalLedgerSequence.called})::text`;
    console.info("INTEGRATED_LEDGER_SEQUENCE=ADVANCED_AND_RESTORED");
  }
  expect(await sequence()).toEqual(originalLedgerSequence);
  cleaned = true;
}

test("IA08 Fixture cleanup restores the migration ledger public catalog and exact sequence state", async () => {
  expect(tenants.length).toBeGreaterThanOrEqual(8);
  await cleanup();
  expect(await catalog()).toEqual(originalCatalog);
  const [count] = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int FROM public."_prisma_migrations"`;
  expect(count.count).toBe(14);
  expect(provider.outbound).toBe(0);
  console.info("INTEGRATED_FIXTURE_CLEANUP=PASS");
  console.info("INTEGRATED_PUBLIC_SCHEMA_CATALOG=RESTORED");
  console.info("INTEGRATED_SEQUENCE_STATE=RESTORED");
});

afterAll(async () => {
  try { await cleanup(); }
  finally {
    await (await import("@/lib/prisma")).default.$disconnect();
    await disconnectIntegrationDatabase();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
