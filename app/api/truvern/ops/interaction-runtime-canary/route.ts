
import { findTruvernFrameworkAssessment as __dr9b_findTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { persistApiTruvernFrameworkFindFirst as __dr9b_persistApiTruvernFrameworkFindFirst } from "@/lib/repositories/api-persistence-extension-repository";
import { persistApiTruvernFrameworkAssessmentFindFirst as __dr9b_persistApiTruvernFrameworkAssessmentFindFirst } from "@/lib/repositories/api-persistence-extension-repository";
import { createTruvernFrameworkAssessment as __dr9b_createTruvernFrameworkAssessment } from "@/lib/repositories/truvern-framework-assessment-repository";
import { createTruvernAssessmentResponses as __dr9b_createTruvernAssessmentResponses } from "@/lib/repositories/truvern-assessment-response-repository";
import { persistApiTruvernAssessmentResponseCount as __dr9b_persistApiTruvernAssessmentResponseCount } from "@/lib/repositories/api-persistence-extension-repository";
import { persistApiTruvernFrameworkAssessmentDelete as __dr9b_persistApiTruvernFrameworkAssessmentDelete } from "@/lib/repositories/api-persistence-extension-repository";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";
import { requireOpsAccess } from "@/lib/auth/truvern-governance";
import {
  findVendorFrameworkAssessmentByToken,
  generateVendorFrameworkAssessmentToken,
} from "@/lib/auth/vendor-framework-assessment-token";
import {
  readTruvernVendorInteractionResponseProvenance,
} from "@/lib/governance/questionnaires/truvern-interaction-response-provenance";
import projectionManifest from "@/lib/governance/questionnaires/truvern-nist-800-53-vendor-213.json";

const CANARY_MARKER =
  "truvernInteractionRuntimeProductionCanary";

const CANARY_VERSION = 1;

const EXPECTED_QUESTION_COUNT = 301;
const EXPECTED_CHANGED_COUNT = 19;
const EXPECTED_UNCHANGED_COUNT =
  EXPECTED_QUESTION_COUNT - EXPECTED_CHANGED_COUNT;

const TARGET_INTERACTION_ID =
  "TRV-Q7R1-001";

const EXPECTED_SHARED_ANSWER =
  "no";

const CERTIFIED_FRAMEWORK_SLUG =
  "nist-800-53-rev5";

const CERTIFIED_FRAMEWORK_VERSION =
  "5.2.0";

const CREATE_CONFIRMATION =
  "CREATE-TRUVERN-INTERACTION-RUNTIME-CANARY";

const DELETE_CONFIRMATION =
  "DELETE-TRUVERN-INTERACTION-RUNTIME-CANARY";

const CANARY_TITLE =
  "Disposable Production Interaction Runtime Canary";

type CanaryRequestBody = {
  operation?: unknown;
  confirmation?: unknown;
  assessmentId?: unknown;
};

type ProjectionComponent = {
  componentId: string;
  canonicalControlId: string;
  canonicalQuestionId: number | string;
};

type ProjectionInteraction = {
  interactionId: string;
  components: ProjectionComponent[];
};

type ProjectionManifest = {
  interactions: ProjectionInteraction[];
};

const manifest =
  projectionManifest as ProjectionManifest;

function safeInteger(
  value: unknown,
): number | null {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    return null;
  }

  return value;
}

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function hasCanaryMarker(
  metadata: unknown,
): boolean {
  if (!isRecord(metadata)) {
    return false;
  }

  return (
    metadata[CANARY_MARKER] === true &&
    metadata.canaryVersion === CANARY_VERSION
  );
}

function getTargetInteraction():
  ProjectionInteraction {
  const matches =
    manifest.interactions.filter(
      (interaction) =>
        interaction.interactionId ===
        TARGET_INTERACTION_ID,
    );

  if (matches.length !== 1) {
    throw new Error(
      "Certified interaction is not unique.",
    );
  }

  const interaction =
    matches[0];

  if (
    interaction.components.length !==
    EXPECTED_CHANGED_COUNT
  ) {
    throw new Error(
      "Certified interaction does not contain exactly 19 components.",
    );
  }

  const controlIds =
    new Set(
      interaction.components.map(
        (component) =>
          component.canonicalControlId,
      ),
    );

  const componentIds =
    new Set(
      interaction.components.map(
        (component) =>
          component.componentId,
      ),
    );

  if (
    controlIds.size !==
      EXPECTED_CHANGED_COUNT ||
    componentIds.size !==
      EXPECTED_CHANGED_COUNT
  ) {
    throw new Error(
      "Certified interaction component identity is not unique.",
    );
  }

  return interaction;
}

async function readCanary(
  assessmentId: number,
) {
  return __dr9b_findTruvernFrameworkAssessment({
    where: {
      id: assessmentId,
    },
    include: {
      responses: {
        orderBy: {
          id: "asc",
        },
        include: {
          question: {
            include: {
              control: true,
            },
          },
        },
      },
    },
  }, prisma);
}

function assertIsolatedCanary(
  assessment: NonNullable<
    Awaited<ReturnType<typeof readCanary>>
  >,
) {
  if (
    assessment.id === 5 ||
    !hasCanaryMarker(assessment.metadata) ||
    assessment.organizationId !== null ||
    assessment.vendorId !== null ||
    assessment.assessmentRunId !== null ||
    assessment.reviewAssignmentId !== null ||
    assessment.title !== CANARY_TITLE ||
    assessment.responses.length !==
      EXPECTED_QUESTION_COUNT
  ) {
    throw new Error(
      "Assessment is not the isolated interaction runtime canary.",
    );
  }
}

export async function POST(
  request: Request,
) {
  await requireOpsAccess();

  let body: CanaryRequestBody;

  try {
    body =
      (await request.json()) as CanaryRequestBody;
  } catch {
    return NextResponse.json(
      {
        error:
          "Invalid JSON body.",
      },
      {
        status: 400,
      },
    );
  }

  const operation =
    typeof body.operation === "string"
      ? body.operation.trim().toUpperCase()
      : "";

  const confirmation =
    typeof body.confirmation === "string"
      ? body.confirmation.trim()
      : "";

  if (operation === "CREATE") {
    if (
      confirmation !==
      CREATE_CONFIRMATION
    ) {
      return NextResponse.json(
        {
          error:
            "Exact CREATE confirmation required.",
        },
        {
          status: 400,
        },
      );
    }

    const targetInteraction =
      getTargetInteraction();

    const framework =
      await __dr9b_persistApiTruvernFrameworkFindFirst({
        where: {
          slug:
            CERTIFIED_FRAMEWORK_SLUG,
          version:
            CERTIFIED_FRAMEWORK_VERSION,
          status:
            "ACTIVE",
        },
        include: {
          controls: {
            orderBy: {
              id: "asc",
            },
            include: {
              questions: {
                orderBy: {
                  id: "asc",
                },
                select: {
                  id: true,
                },
              },
            },
          },
        },
      }, prisma);

    if (!framework) {
      return NextResponse.json(
        {
          error:
            "Certified framework not found.",
        },
        {
          status: 409,
        },
      );
    }

    if (
      framework.controls.length !==
      EXPECTED_QUESTION_COUNT
    ) {
      return NextResponse.json(
        {
          error:
            "Certified framework control-count invariant failed.",
        },
        {
          status: 409,
        },
      );
    }

    const controlIds =
      framework.controls.map(
        (control) =>
          control.controlId,
      );

    if (
      new Set(controlIds).size !==
      EXPECTED_QUESTION_COUNT
    ) {
      return NextResponse.json(
        {
          error:
            "Certified framework control identity is not unique.",
        },
        {
          status: 409,
        },
      );
    }

    if (
      framework.controls.some(
        (control) =>
          control.questions.length !== 1,
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Certified framework does not expose exactly one canonical question per control.",
        },
        {
          status: 409,
        },
      );
    }

    const questionIds =
      framework.controls.map(
        (control) =>
          control.questions[0].id,
      );

    if (
      questionIds.length !==
        EXPECTED_QUESTION_COUNT ||
      new Set(questionIds).size !==
        EXPECTED_QUESTION_COUNT
    ) {
      return NextResponse.json(
        {
          error:
            "Certified framework question identity invariant failed.",
        },
        {
          status: 409,
        },
      );
    }

    const frameworkControlIds =
      new Set(controlIds);

    if (
      targetInteraction.components.some(
        (component) =>
          !frameworkControlIds.has(
            component.canonicalControlId,
          ),
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Certified interaction does not map to the certified framework.",
        },
        {
          status: 409,
        },
      );
    }

    const vendorToken =
      generateVendorFrameworkAssessmentToken();

    const created =
      await prisma.$transaction(
        async (tx) => {
          // Dedicated transaction-scoped lock for this canary.
          // The lock is released when this transaction ends.
          await tx.$queryRaw`
            SELECT pg_advisory_xact_lock(
              ${19112026}::int,
              ${213301}::int
            )::text AS lock_result
          `;

          // Recheck existence after acquiring the lock.
          // This check and the insert share one transaction.
          const existing =
            await __dr9b_persistApiTruvernFrameworkAssessmentFindFirst({
              where: {
                title: CANARY_TITLE,
                organizationId: null,
                vendorId: null,
                assessmentRunId: null,
                reviewAssignmentId: null,
              },
              select: {
                id: true,
              },
            }, tx);

          if (existing) {
            return {
              assessmentId: existing.id,
              vendorToken: null,
              responseCount: 0,
              alreadyExists: true,
            };
          }

          const assessment =
            await __dr9b_createTruvernFrameworkAssessment({
              data: {
                frameworkId:
                  framework.id,
                organizationId:
                  null,
                vendorId:
                  null,
                assessmentRunId:
                  null,
                reviewAssignmentId:
                  null,
                title:
                  CANARY_TITLE,
                status:
                  "VENDOR_IN_PROGRESS",
                vendorToken,
                metadata: {
                  [CANARY_MARKER]:
                    true,
                  canaryVersion:
                    CANARY_VERSION,
                  disposable:
                    true,
                  createdFor:
                    "vendor-interaction-response-production-runtime-certification",
                  targetInteractionId:
                    TARGET_INTERACTION_ID,
                  expectedQuestionCount:
                    EXPECTED_QUESTION_COUNT,
                  expectedChangedCount:
                    EXPECTED_CHANGED_COUNT,
                  expectedUnchangedCount:
                    EXPECTED_UNCHANGED_COUNT,
                },
              },
              select: {
                id: true,
                vendorToken: true,
              },
            }, tx);

          await __dr9b_createTruvernAssessmentResponses({
            data:
              questionIds.map(
                (questionId) => ({
                  assessmentId:
                    assessment.id,
                  questionId,
                  score:
                    null,
                  metadata: {
                    prebuilt:
                      true,
                    [CANARY_MARKER]:
                      true,
                    canaryVersion:
                      CANARY_VERSION,
                  },
                }),
              ),
          }, tx);

          const responseCount =
            await __dr9b_persistApiTruvernAssessmentResponseCount({
              where: {
                assessmentId:
                  assessment.id,
              },
            }, tx);

          if (
            responseCount !==
            EXPECTED_QUESTION_COUNT
          ) {
            throw new Error(
              "Canary response-count invariant failed.",
            );
          }

          return {
            assessmentId:
              assessment.id,
            vendorToken:
              assessment.vendorToken,
            responseCount,
            alreadyExists: false,
          };
        },
      );

    if (created.alreadyExists) {
      return NextResponse.json(
        {
          error:
            "An isolated interaction runtime canary already exists.",
          assessmentId:
            created.assessmentId,
          cleanupRequired: true,
        },
        {
          status: 409,
        },
      );
    }
    const tokenLookup =
      created.vendorToken
        ? await findVendorFrameworkAssessmentByToken(
            created.vendorToken,
          )
        : null;

    if (
      !tokenLookup ||
      tokenLookup.id !==
        created.assessmentId
    ) {
      return NextResponse.json(
        {
          error:
            "Canary created but vendor-token lookup invariant failed.",
          assessmentId:
            created.assessmentId,
          cleanupRequired:
            true,
        },
        {
          status: 500,
        },
      );
    }

    return NextResponse.json({
      ok: true,
      operation:
        "CREATE",
      assessmentId:
        created.assessmentId,
      responseCount:
        created.responseCount,

      // SECURITY:
      // Returned only to the authenticated ops caller.
      // Future certification scripts must retain this value
      // in memory and must never print or transcribe it.
      vendorToken:
        created.vendorToken,

      targetInteractionId:
        TARGET_INTERACTION_ID,
      expectedChanged:
        EXPECTED_CHANGED_COUNT,
      expectedUnchanged:
        EXPECTED_UNCHANGED_COUNT,
      interactionSubmitted:
        false,
    });
  }

  if (operation === "VERIFY") {
    const assessmentId =
      safeInteger(
        body.assessmentId,
      );

    if (!assessmentId) {
      return NextResponse.json(
        {
          error:
            "Valid assessmentId required.",
        },
        {
          status: 400,
        },
      );
    }

    if (assessmentId === 5) {
      return NextResponse.json(
        {
          error:
            "Protected assessment cannot be used as a runtime canary.",
        },
        {
          status: 409,
        },
      );
    }

    const assessment =
      await readCanary(
        assessmentId,
      );

    if (!assessment) {
      return NextResponse.json(
        {
          error:
            "Canary assessment not found.",
        },
        {
          status: 404,
        },
      );
    }

    try {
      assertIsolatedCanary(
        assessment,
      );
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Canary isolation verification failed.",
        },
        {
          status: 409,
        },
      );
    }

    const interaction =
      getTargetInteraction();

    const componentByControlId =
      new Map(
        interaction.components.map(
          (component) => [
            component.canonicalControlId,
            component,
          ],
        ),
      );

    let changed = 0;
    let unchanged = 0;

    const seenComponents =
      new Set<string>();

    for (
      const response of
      assessment.responses
    ) {
      const controlId =
        response.question.control.controlId;

      const component =
        componentByControlId.get(
          controlId,
        );

      const provenance =
        readTruvernVendorInteractionResponseProvenance(
          response.metadata,
        );

      if (component) {
        if (
          response.answer !==
            EXPECTED_SHARED_ANSWER ||
          !provenance ||
          provenance.version !== 1 ||
          provenance.interactionId !==
            TARGET_INTERACTION_ID ||
          provenance.componentId !==
            component.componentId ||
          provenance.mode !==
            "CONFIRMED" ||
          provenance.sharedAnswer !==
            EXPECTED_SHARED_ANSWER ||
          !provenance.confirmedAt ||
          Number.isNaN(
            Date.parse(
              provenance.confirmedAt,
            ),
          )
        ) {
          return NextResponse.json(
            {
              error:
                "Target interaction response verification failed.",
              canonicalControlId:
                controlId,
            },
            {
              status: 409,
            },
          );
        }

        if (
          seenComponents.has(
            component.componentId,
          )
        ) {
          return NextResponse.json(
            {
              error:
                "Duplicate target component detected.",
            },
            {
              status: 409,
            },
          );
        }

        seenComponents.add(
          component.componentId,
        );

        changed += 1;
        continue;
      }

      if (
        provenance !== null ||
        response.answer !== null ||
        !hasCanaryMarker(
          response.metadata,
        )
      ) {
        return NextResponse.json(
          {
            error:
              "Non-target canonical response changed.",
            canonicalControlId:
              controlId,
          },
          {
            status: 409,
          },
        );
      }

      unchanged += 1;
    }

    if (
      changed !==
        EXPECTED_CHANGED_COUNT ||
      unchanged !==
        EXPECTED_UNCHANGED_COUNT ||
      seenComponents.size !==
        EXPECTED_CHANGED_COUNT
    ) {
      return NextResponse.json(
        {
          error:
            "Interaction runtime verification count invariant failed.",
          changed,
          unchanged,
        },
        {
          status: 409,
        },
      );
    }

    return NextResponse.json({
      ok: true,
      operation:
        "VERIFY",
      assessmentId:
        assessment.id,
      interactionId:
        TARGET_INTERACTION_ID,
      changed,
      unchanged,
      provenance:
        "VERIFIED",
    });
  }

  if (operation === "DELETE") {
    const assessmentId =
      safeInteger(
        body.assessmentId,
      );

    if (!assessmentId) {
      return NextResponse.json(
        {
          error:
            "Valid assessmentId required.",
        },
        {
          status: 400,
        },
      );
    }

    if (assessmentId === 5) {
      return NextResponse.json(
        {
          error:
            "Protected assessment cannot be deleted by the runtime canary controller.",
        },
        {
          status: 409,
        },
      );
    }

    if (
      confirmation !==
      DELETE_CONFIRMATION
    ) {
      return NextResponse.json(
        {
          error:
            "Exact DELETE confirmation required.",
        },
        {
          status: 400,
        },
      );
    }

    const candidate =
      await __dr9b_findTruvernFrameworkAssessment({
        where: {
          id:
            assessmentId,
        },
        select: {
          id: true,
          title: true,
          organizationId: true,
          vendorId: true,
          assessmentRunId: true,
          reviewAssignmentId: true,
          metadata: true,
          _count: {
            select: {
              responses: true,
            },
          },
        },
      }, prisma);

    if (
      !candidate ||
      candidate.id === 5 ||
      candidate.title !==
        CANARY_TITLE ||
      !hasCanaryMarker(
        candidate.metadata,
      ) ||
      candidate.organizationId !== null ||
      candidate.vendorId !== null ||
      candidate.assessmentRunId !== null ||
      candidate.reviewAssignmentId !== null ||
      candidate._count.responses !==
        EXPECTED_QUESTION_COUNT
    ) {
      return NextResponse.json(
        {
          error:
            "Canary cleanup eligibility failed.",
        },
        {
          status: 409,
        },
      );
    }

    await prisma.$transaction(
      async (tx) => {
        const revalidated =
          await __dr9b_findTruvernFrameworkAssessment({
            where: {
              id:
                assessmentId,
            },
            select: {
              id: true,
              title: true,
              organizationId: true,
              vendorId: true,
              assessmentRunId: true,
              reviewAssignmentId: true,
              metadata: true,
              _count: {
                select: {
                  responses: true,
                },
              },
            },
          }, tx);

        if (
          !revalidated ||
          revalidated.id === 5 ||
          revalidated.title !==
            CANARY_TITLE ||
          !hasCanaryMarker(
            revalidated.metadata,
          ) ||
          revalidated.organizationId !== null ||
          revalidated.vendorId !== null ||
          revalidated.assessmentRunId !== null ||
          revalidated.reviewAssignmentId !== null ||
          revalidated._count.responses !==
            EXPECTED_QUESTION_COUNT
        ) {
          throw new Error(
            "Canary cleanup revalidation failed.",
          );
        }

        await __dr9b_persistApiTruvernFrameworkAssessmentDelete({
          where: {
            id:
              assessmentId,
          },
        }, tx);
      },
    );

    return NextResponse.json({
      ok: true,
      operation:
        "DELETE",
      assessmentId,
      deleted:
        true,
    });
  }

  return NextResponse.json(
    {
      error:
        "Unsupported operation. Expected CREATE, VERIFY, or DELETE.",
    },
    {
      status: 400,
    },
  );
}