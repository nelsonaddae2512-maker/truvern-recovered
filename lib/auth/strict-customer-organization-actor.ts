import { auth } from "@clerk/nextjs/server";

import type {
  CustomerOrganizationActor,
} from "@/lib/auth/customer-organization-access";

import {
  provisioningReadAdapterDependencies,
  readVerifiedClerkOrganizationMembership,
  readExistingTruvernOrganizationRole,
} from "@/lib/auth/organization-provisioning-read-adapters";

const CUSTOMER_ROLES = new Set([
  "OWNER",
  "ADMIN",
  "ANALYST",
  "VIEWER",
]);

export async function getStrictCustomerOrganizationActor():
  Promise<CustomerOrganizationActor | null> {
  const session = await auth();

  const userId = session.userId?.trim();
  const organizationId = session.orgId?.trim();

  if (!userId || !organizationId) {
    return null;
  }

  const liveMembership =
    await readVerifiedClerkOrganizationMembership(
      {
        authenticatedUserId: userId,
        organizationId,
      },
      provisioningReadAdapterDependencies,
    );

  if (
    !liveMembership ||
    liveMembership.userId !== userId ||
    liveMembership.organizationId !== organizationId ||
    (
      liveMembership.role !== "org:admin" &&
      liveMembership.role !== "org:member"
    )
  ) {
    return null;
  }

  const dependencies = provisioningReadAdapterDependencies;

  const [dbUser, dbOrganization, role] =
    await Promise.all([
      dependencies.findDatabaseUser({
        clerkUserId: userId,
      }),
      dependencies.findDatabaseOrganization({
        clerkOrganizationId: organizationId,
      }),
      readExistingTruvernOrganizationRole(
        {
          authenticatedUserId: userId,
          organizationId,
        },
        dependencies,
      ),
    ]);

  if (
    !dbUser ||
    !dbOrganization ||
    !Number.isSafeInteger(dbUser.id) ||
    dbUser.id <= 0 ||
    !Number.isSafeInteger(dbOrganization.id) ||
    dbOrganization.id <= 0 ||
    !role ||
    !CUSTOMER_ROLES.has(role)
  ) {
    return null;
  }

  return {
    userId,
    dbUserId: dbUser.id,
    organizationId: dbOrganization.id,
    role,
  };
}