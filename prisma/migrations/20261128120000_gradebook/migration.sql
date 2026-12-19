-- Keep the enum addition separate from statements that need to inspect its text.
ALTER TYPE "TestType" ADD VALUE 'continuous';

ALTER TABLE "tests" ADD COLUMN "schedule_id" INTEGER;
ALTER TABLE "test_results" ADD COLUMN "updated_by" INTEGER;

CREATE INDEX "tests_tenant_id_class_id_schedule_id_idx"
ON "tests"("tenant_id", "class_id", "schedule_id");

-- The only grade item with a schedule is the continuous grade for that session.
ALTER TABLE "tests" ADD CONSTRAINT "tests_schedule_scope_check"
CHECK (("type"::text = 'continuous') = ("schedule_id" IS NOT NULL));
CREATE UNIQUE INDEX "tests_one_grade_per_schedule"
ON "tests"("tenant_id", "schedule_id") WHERE "schedule_id" IS NOT NULL;

ALTER TABLE "tests" ADD CONSTRAINT "tests_tenant_id_class_id_schedule_id_fkey"
FOREIGN KEY ("tenant_id", "class_id", "schedule_id")
REFERENCES "schedules"("tenant_id", "class_id", "id")
ON DELETE NO ACTION ON UPDATE RESTRICT;
