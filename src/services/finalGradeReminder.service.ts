import { withTenantTx } from '../database/db';
import { currentTenantId } from '../database/tenant-context';
import { Prisma } from '../generated/prisma';
import { ApiError } from '../utils/apiError';
import { classDateDay } from '../utils/classStatus';
import { gradeLockDeadline, gradeLockDueSoonOnOrBefore, gradeLockOverdueBefore, viDate } from '../utils/gradebook';

/** pending: still has time; due_soon: deadline within the reminder window; overdue: deadline passed. */
export type GradeLockStage = 'pending' | 'due_soon' | 'overdue';
export type UnlockedClass = {
    id: number; name: string; end_date: Date; missing: number; teacher_user_id: number | null; stage: GradeLockStage;
};
const kind = 'grade_lock_reminder';
const recentSince = (now: Date) => new Date(now.getTime() - 86_400_000);
export const gradebookLink = (classId: number, missing = 0) =>
    `/lms/classes/${classId}?tab=grades${missing > 0 ? '&missing=final' : ''}`;
export const missingFinalText = (missing: number) => missing > 0
    ? `Còn ${missing} học viên chưa có điểm cuối khóa.` : 'Đã đủ điểm cuối khóa, chỉ cần khóa sổ điểm.';

/** Completed classes with students whose gradebook has not been locked yet. */
function unlockedClasses(tx: Prisma.TransactionClient, now: Date, options: {
    classId?: number; teacherUserId?: number; overdueOnly?: boolean; automatic?: boolean;
} = {}) {
    const { classId, teacherUserId, overdueOnly, automatic } = options;
    const overdueBefore = gradeLockOverdueBefore(now);
    const dueSoon = gradeLockDueSoonOnOrBefore(now);
    const stage = Prisma.sql`CASE WHEN c.end_date < ${overdueBefore}::date THEN 'overdue'
        WHEN c.end_date <= ${dueSoon}::date THEN 'due_soon' ELSE 'pending' END`;
    return tx.$queryRaw<UnlockedClass[]>(Prisma.sql`
        SELECT c.id, c.name, c.end_date, u.id AS teacher_user_id, ${stage} AS stage,
            (count(e.id) FILTER (WHERE NOT COALESCE(r.score >= 0 AND r.score <= COALESCE(f.max_score, 10)
                AND COALESCE(f.max_score, 10) > 0 AND COALESCE(f.max_score, 10) < 'Infinity'::double precision, false)))::integer AS missing
        FROM classes c
        LEFT JOIN teachers t ON t.id = c.teacher_id AND t.tenant_id = c.tenant_id
        LEFT JOIN users u ON u.id = t.user_id AND u.tenant_id = c.tenant_id AND u.role = 'teacher' AND u.is_active
        LEFT JOIN LATERAL (
            SELECT id, max_score FROM tests
            WHERE tenant_id = c.tenant_id AND class_id = c.id AND type = 'final'
            ORDER BY id DESC LIMIT 1
        ) f ON true
        JOIN class_enrollments e ON e.class_id = c.id AND e.tenant_id = c.tenant_id AND e.status IN ('active', 'completed')
        LEFT JOIN test_results r ON r.tenant_id = c.tenant_id AND r.test_id = f.id AND r.student_id = e.student_id
        WHERE c.tenant_id = ${currentTenantId()} AND c.status = 'completed' AND c.end_date IS NOT NULL
            AND c.grades_locked_at IS NULL
            ${classId === undefined ? Prisma.empty : Prisma.sql`AND c.id = ${classId}`}
            ${teacherUserId === undefined ? Prisma.empty : Prisma.sql`AND u.id = ${teacherUserId}`}
            ${overdueOnly ? Prisma.sql`AND c.end_date < ${overdueBefore}::date` : Prisma.empty}
            ${automatic ? Prisma.sql`AND u.id IS NOT NULL AND c.end_date <= ${dueSoon}::date AND NOT EXISTS (
                SELECT 1 FROM notifications n WHERE n.tenant_id = c.tenant_id AND n.metadata->>'kind' = ${kind}
                    AND n.metadata->>'class_id' = c.id::text
                    AND n.metadata->>'end_date' = to_char(c.end_date, 'YYYY-MM-DD')
                    AND ((n.metadata->>'automatic' = 'true' AND n.metadata->>'stage' = ${stage})
                        OR (n.user_id = u.id AND n."createdAt" >= ${recentSince(now)}))
            )` : Prisma.empty}
        GROUP BY c.id, u.id ORDER BY c.end_date, c.id
        ${automatic ? Prisma.sql`LIMIT 50` : Prisma.empty}
    `);
}

export const finalGradeReminderService = {
    /** Admin work list: classes past the lock deadline. */
    overdue: (now = new Date()) => withTenantTx(tx => unlockedClasses(tx, now, { overdueOnly: true })),
    /** Teacher work list: every ended class of theirs that still needs grades or a lock. */
    forTeacher: (teacherUserId: number, now = new Date()) => withTenantTx(tx => unlockedClasses(tx, now, { teacherUserId })),
    pendingAutomatic: (now: Date) => withTenantTx(tx => unlockedClasses(tx, now, { automatic: true })),
    send: (classId: number, automatic = false, now = new Date()) => withTenantTx(async tx => {
        // Serialize with grade saves and locks, then recheck the class and prior reminders.
        const locked = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM classes
            WHERE id = ${classId} AND tenant_id = ${currentTenantId()} FOR UPDATE`;
        if (!locked.length) throw new ApiError(404, 'Không tìm thấy lớp học.');
        const [item] = await unlockedClasses(tx, now, { classId });
        if (!item) return { sent: false, reason: 'Lớp chưa kết thúc hoặc sổ điểm đã khóa.' };
        if (!item.teacher_user_id) return { sent: false, reason: 'Lớp chưa có tài khoản giáo viên phụ trách đang hoạt động.' };

        const endDate = classDateDay(item.end_date)!;
        const sameDeadline: Prisma.NotificationWhereInput[] = [
            { metadata: { path: ['kind'], equals: kind } },
            { metadata: { path: ['class_id'], equals: classId } },
            { metadata: { path: ['end_date'], equals: endDate } },
        ];
        const recent = { user_id: item.teacher_user_id, createdAt: { gte: recentSince(now) } };
        const previous = await tx.notification.findFirst({ where: { tenant_id: currentTenantId(), AND: sameDeadline, ...(automatic
            ? { OR: [{ AND: [{ metadata: { path: ['automatic'], equals: true } }, { metadata: { path: ['stage'], equals: item.stage } }] }, recent] }
            : recent),
        }, select: { id: true } });
        if (previous) return { sent: false, reason: 'Giáo viên đã được nhắc trong 24 giờ qua.' };

        const deadline = viDate(gradeLockDeadline(item.end_date)!);
        const overdue = item.stage === 'overdue';
        await tx.notification.create({ data: {
            user_id: item.teacher_user_id, type: 'general',
            title: overdue ? 'Quá hạn khóa sổ điểm' : 'Nhắc nhập và khóa sổ điểm',
            message: `Lớp ${item.name} ${overdue ? `đã quá hạn khóa sổ điểm (${deadline})` : `cần khóa sổ điểm trước ${deadline}`}. `
                + missingFinalText(item.missing),
            link: gradebookLink(classId, item.missing),
            metadata: { kind, class_id: classId, end_date: endDate, stage: item.stage, automatic },
        } });
        return { sent: true, reason: 'Đã gửi nhắc giáo viên.' };
    }),
};

export function gradeLockDeadlineInstant(end: Date) {
    return new Date(`${gradeLockDeadline(end)}T23:59:59+07:00`);
}
