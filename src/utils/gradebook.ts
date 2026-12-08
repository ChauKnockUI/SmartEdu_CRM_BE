import { z } from 'zod';
import { classDateDay, vietnamClassDay } from './classStatus';

export const gradeTypes = ['continuous', 'midterm', 'final'] as const;
export type GradeType = typeof gradeTypes[number];
export const gradeLabels: Record<GradeType, string> = {
    continuous: 'Điểm bài tập', midterm: 'Giữa khóa', final: 'Cuối khóa',
};
export const gradeEnrollmentStatuses = ['active', 'completed'] as const;
/** Grades must be complete and locked within this many days after the class ends. */
export const gradeLockGraceDays = 14;
/** The teacher is reminded when this many days or fewer remain before the deadline. */
export const gradeLockReminderDays = 3;
const dayMs = 86_400_000;
const shiftDay = (day: string, days: number) => new Date(Date.parse(day) + days * dayMs).toISOString().slice(0, 10);

export function gradeLockDeadline(end: Date | null) {
    const day = classDateDay(end);
    return day ? shiftDay(day, gradeLockGraceDays) : null;
}

/** Classes that ended before this day are past the lock deadline. */
export const gradeLockOverdueBefore = (now: Date) => shiftDay(vietnamClassDay(now), -gradeLockGraceDays);
/** Classes that ended on or before this day have at most gradeLockReminderDays left. */
export const gradeLockDueSoonOnOrBefore = (now: Date) =>
    shiftDay(vietnamClassDay(now), gradeLockReminderDays - gradeLockGraceDays);

export const viDate = (day: string) => day.split('-').reverse().join('/');

export const gradeBatch = z.object({
    results: z.array(z.object({
        student_id: z.number().int().positive().max(2147483647),
        score: z.number().finite().min(0).max(10).nullable(),
        feedback: z.string().trim().max(500).nullish(),
    })).min(1).max(500),
}).refine(({ results }) => new Set(results.map(row => row.student_id)).size === results.length);

export function scoreOutOfTen(score: number | null | undefined, max: number | null) {
    if (score == null || !Number.isFinite(score) || (max !== null && (!Number.isFinite(max) || max <= 0))) return null;
    const scaled = max === null || max === 10 ? score : score / max * 10;
    return scaled >= 0 && scaled <= 10 ? scaled : null;
}

export const roundGrade = (score: number) => Math.round(score * 100) / 100;
