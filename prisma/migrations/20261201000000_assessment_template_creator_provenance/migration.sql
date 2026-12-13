-- AlterTable
ALTER TABLE "AssessmentTemplate" ADD COLUMN     "creatorUserId" INTEGER;

-- CreateIndex
CREATE INDEX "AssessmentTemplate_creatorUserId_idx" ON "AssessmentTemplate"("creatorUserId");

-- AddForeignKey
ALTER TABLE "AssessmentTemplate" ADD CONSTRAINT "AssessmentTemplate_creatorUserId_fkey" FOREIGN KEY ("creatorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

