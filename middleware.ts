// middleware.ts
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

/**
 * Public routes (no auth required)
 */
const isPublicRoute = createRouteMatcher([
  "/",
  "/pricing",
  "/plans",
  "/truvern-reviews(.*)",
  "/contact",
  "/features",
  "/trust-network",
  "/terms",
  "/privacy",
  "/dpa",
  "/subprocessors",
  "/assessment/demo",

  // Token-authenticated comprehensive vendor assessment workflow.
  // Bearer authorization is performed inside these handlers.
  "/vendor-framework-assessment(.*)",
  "/api/vendor-framework-assessment(.*)",
  "/sign-in(.*)",
  "/sign-up(.*)",

  // Public cryptographic verification surfaces.
  // No customer-private assessment data is exposed by this page.
  "/verify(.*)",

  // Board packet supports public token mode
  "/board-packet(.*)",

  // Org bootstrap page must be reachable
  "/select-org(.*)",
  // Token-authenticated vendor assessment workflow.
  // These handlers validate the assessment token themselves.
  "/vendor-assessment(.*)",
  "/vendor-portal/assessment-answers",
  "/vendor-portal/assessment-submit",
]);

/**
 * API routes that must NOT redirect to /sign-in from middleware.
 * Route handlers should return JSON/CSV status codes.
 */
const isApiNoRedirectRoute = createRouteMatcher([
  "/api/cron(.*)",
  "/api/issues(.*)",

  // Organization-scoped vendor APIs own their JSON auth responses.
  // Do not replace API 401/403 responses with Clerk HTML redirects.
  "/api/vendors(.*)",

  // Public vendor assessment APIs are authenticated by assessment token
  // inside their route handlers, not by a Clerk browser session.
  "/api/vendor-assessment(.*)",
  "/api/vendor/evidence-upload",

  // Legacy vendor remediation submit is intentionally retired and must
  // reach its fail-closed 410 handler instead of redirecting to sign-in.
  "/api/vendor/remediation-packages(.*)",
  "/api/review-desk(.*)",
  "/api/governance(.*)",
  "/api/truvern/ops(.*)",
  "/api/stripe/webhook",

  // Resend inbound email webhook.
  // Authenticated by Svix/Resend signature verification,
  // not by a Clerk browser session.
  "/api/webhooks/resend",
  // canonical trust network export route
  "/api/trust-network-export(.*)",

  // legacy shim route must also not redirect (so it can 307 -> canonical)
  "/api/trust-network/export(.*)",

  "/api/auth/(.*)",
]);

async function assertTruvernPreviewClerkIdentity(): Promise<void> {
  if (process.env.VERCEL_ENV !== "preview") {
    return;
  }

  const publishable = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  const secret = process.env.CLERK_SECRET_KEY;

  if (
    !publishable ||
    !secret ||
    !/^pk_test_[A-Za-z0-9_+/=-]+$/.test(publishable) ||
    !/^sk_test_[A-Za-z0-9_+/=-]+$/.test(secret)
  ) {
    throw new Error("TRUVERN_PREVIEW_CLERK_IDENTITY_REJECTED");
  }

  let decoded: string;

  try {
    const encoded = publishable
      .slice("pk_test_".length)
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    decoded = atob(encoded);
  } catch {
    throw new Error("TRUVERN_PREVIEW_CLERK_IDENTITY_REJECTED");
  }

  if (decoded !== "kind-manatee-1024.clerk.accounts.dev$") {
    throw new Error("TRUVERN_PREVIEW_CLERK_IDENTITY_REJECTED");
  }

  const secretBytes = new TextEncoder().encode(secret);

  let fingerprint: string;

  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      secretBytes
    );

    fingerprint = Array.from(new Uint8Array(digest))
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
  } finally {
    secretBytes.fill(0);
  }

  if (fingerprint !== "2c1cbe07cf4131c1c9701f87b7f824486c68339ecf6b4b1403cffb552f0e1bf4") {
    throw new Error("TRUVERN_PREVIEW_CLERK_IDENTITY_REJECTED");
  }
}


const truvernClerkMiddleware = clerkMiddleware(async (authFn, req) => {
  const res = NextResponse.next();

  // CRITICAL: always call authFn() so Clerk can hydrate request auth
  const a = await authFn();

  // Optional: lightweight dev-only marker (no identifiers)
  if (process.env.NODE_ENV !== "production") {
    res.headers.set("x-truvern-mw", "1");
  }


  const pathname = req.nextUrl.pathname;

  const shouldNoIndex =
    pathname.startsWith("/dashboard") ||
    pathname.startsWith("/vendors") ||
    pathname.startsWith("/review-desk") ||
    pathname.startsWith("/assessments") ||
    pathname.startsWith("/billing") ||
    pathname.startsWith("/truvern") ||
    pathname.startsWith("/board-packet") ||
    pathname.startsWith("/api");

  if (shouldNoIndex) {
    res.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  }

  // Public routes always allowed
  if (isPublicRoute(req)) return res;

  // API routes: never redirect (let handlers return JSON/CSV status)
  if (isApiNoRedirectRoute(req)) return res;

  // Protected pages: require sign-in
  if (!a.userId) {
    return a.redirectToSignIn({ returnBackUrl: req.url });
  }

  return res;
});

export default async function truvernMiddleware(
  ...args: Parameters<typeof truvernClerkMiddleware>
) {
  if (process.env.VERCEL_ENV === "preview") {
    try {
      await assertTruvernPreviewClerkIdentity();
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: "TRUVERN_PREVIEW_CLERK_IDENTITY_REJECTED",
        },
        { status: 503 }
      );
    }
  }

  return truvernClerkMiddleware(...args);
}


export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
