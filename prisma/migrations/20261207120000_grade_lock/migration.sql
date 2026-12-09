-- A locked gradebook is read-only until an admin unlocks it.
ALTER TABLE "classes" ADD COLUMN "grades_locked_at" TIMESTAMPTZ(6);
ALTER TABLE "classes" ADD COLUMN "grades_locked_by" INTEGER;
