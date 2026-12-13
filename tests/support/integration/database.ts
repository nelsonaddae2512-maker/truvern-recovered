import { PrismaClient } from "@prisma/client";
import { assertExactIsolatedUrl } from "./environment";
import type {
  IntegrationDatabaseIdentity,
} from "./environment";

let integrationPrismaClient: PrismaClient | undefined;

export type ConnectedDatabaseIdentity = {
  database: string;
  schema: string;
  currentUser: string;
  serverAddress: string;
  serverPort: number;
  clientAddress: string;
};

let verifiedIntegrationClient: PrismaClient | undefined;

export function assertVerifiedIntegrationClient(): void {
  if (
    !verifiedIntegrationClient ||
    integrationPrismaClient !== verifiedIntegrationClient
  ) {
    throw new Error(
      "Integration database access refused: session not verified.",
    );
  }

  assertExactIsolatedUrl(
    String(process.env.DATABASE_URL || ""),
    "DATABASE_URL",
  );
  assertExactIsolatedUrl(
    String(process.env.DIRECT_URL || ""),
    "DIRECT_URL",
  );
}

function createIntegrationPrismaClient(): PrismaClient {
  if (
    process.env.TRUVERN_INTEGRATION_TESTS !== "1"
  ) {
    throw new Error(
      [
        "Integration Prisma client initialization refused.",
        "Call configureIntegrationEnvironment() before",
        "importing or creating the integration database client.",
      ].join(" "),
    );
  }

  assertExactIsolatedUrl(
    String(process.env.DATABASE_URL || ""),
    "DATABASE_URL",
  );
  assertExactIsolatedUrl(
    String(process.env.DIRECT_URL || ""),
    "DIRECT_URL",
  );

  return new PrismaClient({
    log:
      process.env.TRUVERN_INTEGRATION_SQL_LOG === "1"
        ? ["query", "warn", "error"]
        : ["warn", "error"],
  });
}

function getUnverifiedIntegrationPrisma(): PrismaClient {
  if (!integrationPrismaClient) {
    integrationPrismaClient =
      createIntegrationPrismaClient();
  }

  return integrationPrismaClient;
}

export function getIntegrationPrisma(): PrismaClient {
  assertVerifiedIntegrationClient();
  return verifiedIntegrationClient!;
}
export async function readConnectedDatabaseIdentity():
  Promise<ConnectedDatabaseIdentity> {
  const prisma = getUnverifiedIntegrationPrisma();

  const rows = await prisma.$queryRaw<
    ConnectedDatabaseIdentity[]
  >`
    SELECT
      current_database()::text AS "database",
      current_schema()::text AS "schema",
      current_user::text AS "currentUser",
      inet_server_addr()::text AS "serverAddress",
      inet_server_port()::integer AS "serverPort",
      inet_client_addr()::text AS "clientAddress"
  `;

  const identity = rows[0];

  if (
    rows.length !== 1 ||
    !identity?.database ||
    !identity?.schema ||
    !identity?.currentUser ||
    !identity?.serverAddress ||
    !identity?.clientAddress ||
    identity.serverPort == null
  ) {
    throw new Error(
      "Unable to resolve active integration database identity.",
    );
  }

  return identity;
}
export async function verifyIntegrationConnection(
  expected: IntegrationDatabaseIdentity,
): Promise<ConnectedDatabaseIdentity> {
  const connected =
    await readConnectedDatabaseIdentity();

  if (
    expected.host !== "127.0.0.1" ||
    expected.port !== "55439" ||
    expected.database !== "truvern_isolated_test" ||
    expected.schema !== "public" ||
    connected.database !== "truvern_isolated_test" ||
    connected.schema !== "public" ||
    connected.currentUser !== "truvern_isolated_runner" ||
    connected.serverAddress !== "127.0.0.1" ||
    connected.serverPort !== 55439
  ) {
    throw new Error(
      "Integration PostgreSQL identity mismatch. Execution refused.",
    );
  }

  return connected;
}
export async function connectIntegrationDatabase(
  expected: IntegrationDatabaseIdentity,
): Promise<ConnectedDatabaseIdentity> {
  if (integrationPrismaClient) {
    throw new Error(
      "Integration database connection refused: existing client must be disconnected first.",
    );
  }

  verifiedIntegrationClient = undefined;

  assertExactIsolatedUrl(
    String(process.env.DATABASE_URL || ""),
    "DATABASE_URL",
  );
  assertExactIsolatedUrl(
    String(process.env.DIRECT_URL || ""),
    "DIRECT_URL",
  );

  const prisma = getUnverifiedIntegrationPrisma();

  try {
    await prisma.$connect();

    const connected =
      await verifyIntegrationConnection(expected);

    verifiedIntegrationClient = prisma;
    return connected;
  } catch (error) {
    verifiedIntegrationClient = undefined;

    try {
      await prisma.$disconnect();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Integration connection failed and cleanup also failed.",
      );
    } finally {
      integrationPrismaClient = undefined;
    }

    throw error;
  }
}
export async function disconnectIntegrationDatabase():
  Promise<void> {
  const prisma =
    integrationPrismaClient;

  verifiedIntegrationClient = undefined;
  integrationPrismaClient = undefined;

  if (!prisma) {
    return;
  }

  await prisma.$disconnect();
}