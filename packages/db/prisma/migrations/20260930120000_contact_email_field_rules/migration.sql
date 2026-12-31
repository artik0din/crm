-- CreateTable
CREATE TABLE "contactEmailFieldRule" (
    "id" TEXT NOT NULL,
    "pattern" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "optionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contactEmailFieldRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "contactEmailFieldRule_pattern_idx" ON "contactEmailFieldRule"("pattern");

-- CreateIndex
CREATE INDEX "contactEmailFieldRule_optionId_idx" ON "contactEmailFieldRule"("optionId");

-- CreateIndex
CREATE UNIQUE INDEX "contactEmailFieldRule_fieldId_pattern_key" ON "contactEmailFieldRule"("fieldId", "pattern");

-- AddForeignKey
ALTER TABLE "contactEmailFieldRule" ADD CONSTRAINT "contactEmailFieldRule_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "fieldDefinition"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contactEmailFieldRule" ADD CONSTRAINT "contactEmailFieldRule_optionId_fkey" FOREIGN KEY ("optionId") REFERENCES "fieldOption"("id") ON DELETE CASCADE ON UPDATE CASCADE;
