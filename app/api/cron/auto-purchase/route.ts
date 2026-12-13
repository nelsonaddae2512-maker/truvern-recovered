import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { autoPurchaseEnabled, runAutoPurchaseWorker } from "@/lib/services/auto-purchase-application";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const digest = (value: string) => createHash("sha256").update(value).digest();

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!autoPurchaseEnabled() || !secret || !stripe) {
    return json({ error: "Auto-purchase worker is unavailable." }, 503);
  }
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`))) {
    return json({ error: "Unauthorized." }, 401);
  }
  try {
    return json(await runAutoPurchaseWorker(stripe));
  } catch {
    return json({ error: "Auto-purchase worker could not read pending authorizations." }, 500);
  }
}
