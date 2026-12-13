import prisma from "@/lib/prisma";

export type AssessmentLaunchTemplateRow = {
  id: number;
  name: string;
  catalogKey: string | null;
  accessTier: string | null;
  source: string | null;
  origin: string | null;
  isSystem: boolean;
  isActive: boolean;
  creatorUserId: number | null;
  organizationId: number | null;
  sourceClerkOrganizationId: string | null;
};

export async function readAssessmentLaunchTemplate(
  templateId: number,
): Promise<AssessmentLaunchTemplateRow[]> {
  return prisma.$queryRaw<AssessmentLaunchTemplateRow[]>`
    select
      t.id,
      t.name,
      t."catalogKey",
      t."accessTier"::text as "accessTier",
      t.source::text as source,
      t.origin::text as origin,
      t."isSystem",
      t."isActive",
      t."creatorUserId",
      t."organizationId",
      o."clerkOrgId" as "sourceClerkOrganizationId"
    from "AssessmentTemplate" t
    left join "Organization" o
      on o.id = t."organizationId"
    where t.id = ${templateId}
    limit 1
  `;
}

export async function insertAssessmentLaunchRun(input: {
  organizationId: number;
  vendorId: number;
  assessmentId: number;
  templateId: number;
  startedAt: Date;
}): Promise<Array<{ id: number }>> {
  return prisma.$queryRaw<Array<{ id: number }>>`
    insert into "AssessmentRun" (
      "organizationId",
      "vendorId",
      "assessmentId",
      "templateId",
      "status",
      "startedAt",
      "createdAt",
      "updatedAt"
    )
    values (
      ${input.organizationId},
      ${input.vendorId},
      ${input.assessmentId},
      ${input.templateId},
      'LAUNCHED'::"AssessmentStatus",
      ${input.startedAt},
      ${input.startedAt},
      ${input.startedAt}
    )
    returning "id"
  `;
}