// app/api/review-desk/reviews/route.ts

import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { requireDbOrganization } from "@/lib/org-db";
import prisma from "@/lib/prisma";
import { aggregateTruvernCreditLedger } from "@/lib/repositories/review-credit-ledger-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

type OrgJsonRow = {
  orgJson: Record<string, unknown> | null;
};

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

async function requireApiAuth() {
  const { userId } = await auth();

  if (!userId) {
    return {
      ok: false as const,
      response: json(401, { ok: false, error: "Unauthorized" }),
    };
  }

  try {
    const org = await requireDbOrganization();

    return {
      ok: true as const,
      userId,
      org,
    };
  } catch {
    return {
      ok: false as const,
      response: json(403, { ok: false, error: "Organization required" }),
    };
  }
}

function toInt(v: unknown) {
  if (typeof v !== "number" && typeof v !== "string") {
    return null;
  }

  if (typeof v === "string" && !/^[0-9]+$/.test(v)) {
    return null;
  }

  const n = typeof v === "number" ? v : Number(v);

  return Number.isSafeInteger(n) &&
    n > 0 &&
    n <= 2147483647
    ? n
    : null;
}

function reviewCreditCost() {
  return 1;
}

function upper(v: unknown) {
  return String(v ?? "").trim().toUpperCase();
}

function truthy(v: unknown) {
  if (typeof v === "boolean") return v;
  const s = String(v ?? "").trim().toLowerCase();
  return ["true", "1", "yes", "active", "enabled"].includes(s);
}

function readFirstString(obj: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  return null;
}

function hasActiveOverride(org: Record<string, unknown>) {
  const directOverride =
    truthy(org.truvernOpsOverride) ||
    truthy(org.truvernReviewOverride) ||
    truthy(org.truvernOverride) ||
    truthy(org.reviewOverride) ||
    truthy(org.hasTruvernAccess) ||
    truthy(org.hasTruvernReviewAccess);

  if (directOverride) return true;

  const overrideUntil =
    org.truvernOverrideUntil ??
    org.truvernOpsOverrideUntil ??
    org.truvernReviewOverrideUntil ??
    org.reviewOverrideUntil;

  if (typeof overrideUntil === "string" || overrideUntil instanceof Date) {
    const expiresAt = new Date(overrideUntil);
    if (Number.isFinite(expiresAt.getTime()) && expiresAt > new Date()) {
      return true;
    }
  }

  return false;
}

function resolveEligiblePlan(org: Record<string, unknown>) {
  const plan = upper(
    readFirstString(org, [
      "plan",
      "billingPlan",
      "subscriptionPlan",
      "membershipTier",
      "tier",
      "accessTier",
      "customerPlan",
      "organizationPlan",
    ]),
  );

  if (plan === "TRUVERN_UNLIMITED") {
    return plan;
  }

  return null;
}

async function getTruvernAccess(organizationId: number) {
  const requiredCredits = reviewCreditCost();

  const aggregate = await aggregateTruvernCreditLedger({
    where: {
      organizationId,
      status: "POSTED",
    },
    _sum: {
      availableDelta: true,
      reservedDelta: true,
      consumedDelta: true,
    },
  });

  const balance = {
    availableCredits: aggregate._sum.availableDelta ?? 0,
    reservedCredits: aggregate._sum.reservedDelta ?? 0,
    consumedCredits: aggregate._sum.consumedDelta ?? 0,
  };

  const availableCredits = balance.availableCredits;
  const reservedCredits = balance.reservedCredits;
  const consumedCredits = balance.consumedCredits;

  for (const value of [
    availableCredits,
    reservedCredits,
    consumedCredits,
  ]) {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new Error("TRUVERN_CREDIT_LEDGER_INVALID");
    }
  }

  const orgRows = await prisma.$queryRaw<OrgJsonRow[]>`
    select to_jsonb(o) as "orgJson"
    from "Organization" o
    where o.id = ${organizationId}
    limit 1
  `;

  const org = orgRows[0]?.orgJson ?? {};
  const eligiblePlan = resolveEligiblePlan(org);
  // Access overrides do not substitute for funding.

  return {
    allowed: availableCredits >= requiredCredits,
    requiredCredits,
    availableCredits,
    reservedCredits,
    consumedCredits,
    eligiblePlan,
  };
}

export async function POST(req: Request) {
  try {
    const gate = await requireApiAuth();

    if (!gate.ok) {
      return gate.response;
    }
    const body = await req.json().catch(() => ({}));
    const vendorId = toInt(body?.vendorId);

    if (!vendorId) {
      return json(400, {
        ok: false,
        error: "Invalid vendorId",
      });
    }

    if (!("id" in gate.org)) {
      return json(403, {
        ok: false,
        error: "Organization required",
      });
    }

    const organizationId = gate.org.id;

    const vendors = await prisma.$queryRaw<
      Array<{ id: number; organizationId: number }>
    >`
      select id, "organizationId"
      from "Vendor"
      where id = ${vendorId}
        and "organizationId" = ${organizationId}
      limit 1
    `;

    const vendor = vendors[0];

    if (!vendor) {
      return json(404, {
        ok: false,
        error: "Vendor not found",
      });
    }

    const access = await getTruvernAccess(vendor.organizationId);

    if (!access.allowed) {
      return json(402, {
        ok: false,
        code: "TRUVERN_ACCESS_REQUIRED",
        error:
          "Truvern Expert Review requires an available Truvern credit.",
        requiredCredits: access.requiredCredits,
        availableCredits: access.availableCredits,
        reservedCredits: access.reservedCredits,
        consumedCredits: access.consumedCredits,
        eligiblePlan: access.eligiblePlan,
        fundingUrl: "/billing/credits",
      });
    }

    return json(200, {
      ok: true,
      redirectUrl: `/review-desk?vendorId=${vendorId}`,
    });
  } catch (error) {
    console.error("TRUVERN_REVIEW_INTAKE_ERROR", error);
    return json(500, {
      ok: false,
      error: "Failed to create review intake",
    });
  }
}


