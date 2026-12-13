import { getStrictCustomerOrganizationActor } from "@/lib/auth/strict-customer-organization-actor";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  launchAssessment,
} from "@/lib/services/assessment-launch-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

type Params = {
  params:
    | Promise<{ id: string }>
    | { id: string };
};

function parseId(value: unknown): number | null {
  const parsed = Number(
    String(value ?? "").trim(),
  );

  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : null;
}

function parseDueAt(value: unknown): Date | null {
  const raw = String(value ?? "").trim();

  if (!raw) {
    return null;
  }

  const date =
    new Date(`${raw}T12:00:00.000Z`);

  return Number.isNaN(date.getTime())
    ? null
    : date;
}

export async function POST(
  req: Request,
  { params }: Params,
) {
  const session = await auth();

  if (!session.userId) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const actor = await getStrictCustomerOrganizationActor();

  if (
    !actor ||
    actor.userId !== session.userId ||
    !["OWNER", "ADMIN", "ANALYST"].includes(actor.role)
  ) {
    return NextResponse.json(
      { ok: false, error: "Launch not authorized." },
      { status: 403, headers: { "cache-control": "no-store" } },
    );
  }

  const resolvedParams = await params;
  const vendorId = parseId(resolvedParams.id);

  if (!vendorId) {
    return NextResponse.json(
      {
        ok: false,
        error: "Invalid vendor id.",
      },
      {
        status: 400,
      },
    );
  }

  const parsedBody: unknown =
    await req.json().catch(() => null);

  if (
    !parsedBody ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody)
  ) {
    return NextResponse.json(
      { ok: false, error: "Invalid request body." },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }

  const body = parsedBody as Record<string, unknown>;

  const templateId = parseId(body.templateId);
  const title =
    String(body.title ?? "").trim();

  const dueAt = parseDueAt(body.dueAt);

  if (!templateId) {
    return NextResponse.json(
      {
        ok: false,
        error: "Template is required.",
      },
      {
        status: 400,
      },
    );
  }

  const result = await launchAssessment({
    vendorId,
    templateId,
    authorization: { kind: "CUSTOMER", actor },
    title,
    dueAt,
  });

  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: result.error,
      },
      {
        status: result.status,
      },
    );
  }

  return NextResponse.json({
    ok: true,
    ...(result.reused
      ? {
          reused: true,
        }
      : {}),
    id: result.id,
    assessmentId: result.assessmentId,
    assessmentRunId:
      result.assessmentRunId,
    token: result.token,
    vendorUrl: result.vendorUrl,
    redirectUrl: result.redirectUrl,
  });
}