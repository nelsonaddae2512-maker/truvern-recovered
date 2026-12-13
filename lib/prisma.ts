import { PrismaClient } from "@prisma/client";

function assertTruvernPreviewDatabaseIdentity(): void {
  if (process.env.VERCEL_ENV !== "preview") {
    return;
  }

  const approvedHost =
    "ep-autumn-violet-bbsyu3ez.c-15.us-east-1.aws.neon.tech";

  for (const name of ["DATABASE_URL", "DIRECT_URL"] as const) {
    const raw = process.env[name];

    if (!raw || raw !== raw.trim()) {
      throw new Error("TRUVERN_PREVIEW_DATABASE_IDENTITY_REJECTED");
    }

    let destination: URL;

    try {
      destination = new URL(raw);
    } catch {
      throw new Error("TRUVERN_PREVIEW_DATABASE_IDENTITY_REJECTED");
    }

    if (
      !["postgresql:", "postgres:"].includes(destination.protocol) ||
      destination.hostname !== approvedHost ||
      !["", "5432"].includes(destination.port) ||
      destination.username !== "truvern_preview_owner" ||
      !destination.password ||
      destination.pathname !== "/truvern_preview" ||
      destination.hash !== ""
    ) {
      throw new Error("TRUVERN_PREVIEW_DATABASE_IDENTITY_REJECTED");
    }

    const approvedParameters = new Set([
      "sslmode",
      "channel_binding",
    ]);

    const observedParameters = new Set<string>();

    destination.searchParams.forEach((_value, key) => {
      if (
        !approvedParameters.has(key) ||
        observedParameters.has(key)
      ) {
        throw new Error("TRUVERN_PREVIEW_DATABASE_PARAMETERS_REJECTED");
      }

      observedParameters.add(key);
    });

    if (
      destination.searchParams.get("sslmode") !== "require" ||
      destination.searchParams.get("channel_binding") !== "require"
    ) {
      throw new Error("TRUVERN_PREVIEW_DATABASE_TLS_POLICY_REJECTED");
    }
  }
}

assertTruvernPreviewDatabaseIdentity();


const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export default prisma;
