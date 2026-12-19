import { withTenantTx } from '../database/db';
import { currentTenantId } from '../database/tenant-context';
import { Prisma } from '../generated/prisma';
import type { AcademicActor } from '../utils/academicAccess';
import { ApiError } from '../utils/apiError';
import { scheduleMoment } from '../utils/classScheduling';
import { classDateDay, effectiveClassStatus, vietnamClassDay } from '../utils/classStatus';
import { gradeBatch, gradeEnrollmentStatuses, gradeLabels, gradeLockDeadline, gradeTypes,
    roundGrade, scoreOutOfTen, type GradeType } from '../utils/gradebook';
import { gradebookLink } from './finalGradeReminder.service';

type Tx = Prisma.TransactionClient;
type FormalGrade = Exclude<GradeType, 'continuous'>;
const enrollmentStatus = { in: [...gradeEnrollmentStatuses] };
const enrollmentSelect = { student: { select: { id: true, full_name: true } } } as const;
const resultSelect = { student_id: true, score: true, feedback: true } as const;
const testInclude = { testResults: { select: resultSelect },
    schedule: { select: { id: true, date: true, start_time: true, status: true } } } as const;
const teacherUser = { user: { select: { id: true, role: true, is_active: true } } } as const;
type TestWithResults = Prisma.TestGetPayload<{ include: typeof testInclude }>;

const lockedMessage = 'Sổ điểm đã khóa. Liên hệ Admin nếu cần mở khóa để sửa điểm.';

const resultsByStudent = (test?: TestWithResults) => new Map(test?.testResults.map(row => [
    row.student_id, { score: scoreOutOfTen(row.score, test.max_score), feedback: row.feedback },
]));

/** Mean of the continuous (per-session) grades of each student, ignoring cancelled sessions and blanks. */
function continuousAverages(tests: TestWithResults[]) {
    const totals = new Map<number, { total: number; count: number }>();
    for (const test of tests) {
        if (test.type !== 'continuous' || test.schedule?.status === 'cancelled') continue;
        for (const [studentId, grade] of resultsByStudent(test)) {
            if (grade.score === null) continue;
            const current = totals.get(studentId) ?? { total: 0, count: 0 };
            totals.set(studentId, { total: current.total + grade.score, count: current.count + 1 });
        }
    }
    return new Map([...totals].map(([studentId, { total, count }]) => [studentId, roundGrade(total / count)]));
}

async function roster(tx: Tx, classId: number) {
    return (await tx.classEnrollment.findMany({ where: { tenant_id: currentTenantId(), class_id: classId, status: enrollmentStatus },
        select: enrollmentSelect, orderBy: [{ student: { full_name: 'asc' } }, { student_id: 'asc' }],
    })).map(({ student }) => student);
}

const gradeTests = (tx: Tx, classId: number) => tx.test.findMany({
    where: { tenant_id: currentTenantId(), class_id: classId, type: { in: [...gradeTypes] } },
    include: testInclude, orderBy: { id: 'desc' },
});

async function staffClass(tx: Tx, classId: number, actor: AcademicActor) {
    const item = await tx.class.findFirst({
        where: { id: classId, tenant_id: currentTenantId(), ...(actor.role === 'teacher' ? { teacher: { user_id: actor.userId } } : {}) },
        select: { id: true, name: true, status: true, start_date: true, end_date: true, grades_locked_at: true, grades_locked_by: true,
            teacher: { select: teacherUser } },
    });
    if (!item) throw new ApiError(404, 'Không tìm thấy lớp trong phạm vi phụ trách.');
    return { ...item, status: effectiveClassStatus(item) };
}
type StaffClass = Awaited<ReturnType<typeof staffClass>>;

/** Why midterm/final grades cannot be edited right now, or null when they can. */
function formalEditBlock(item: StaffClass) {
    if (item.status === 'cancelled') return 'Lớp học đã hủy.';
    if (item.status === 'upcoming') return 'Có thể nhập điểm giữa khóa và cuối khóa khi lớp bắt đầu.';
    if (item.grades_locked_at) return lockedMessage;
    return null;
}

/** Why the gradebook cannot be locked right now, or null when it can. */
function lockBlock(item: StaffClass, missing: number) {
    if (item.grades_locked_at) return 'Sổ điểm đã khóa.';
    if (item.status === 'cancelled') return 'Lớp học đã hủy.';
    if (item.status !== 'completed') return 'Chỉ khóa sổ điểm khi lớp đã kết thúc.';
    if (missing > 0) return `Còn ${missing} học viên chưa có điểm cuối khóa.`;
    return null;
}

async function missingFinal(tx: Tx, classId: number) {
    const [students, tests] = await Promise.all([roster(tx, classId), gradeTests(tx, classId)]);
    const final = resultsByStudent(tests.find(test => test.type === 'final'));
    return students.filter(student => final.get(student.id)?.score == null).length;
}

async function staffSession(tx: Tx, scheduleId: number, actor: AcademicActor) {
    const session = await tx.schedule.findFirst({
        where: { id: scheduleId, tenant_id: currentTenantId(), ...(actor.role === 'teacher' ? { OR: [
            { teacher: { user_id: actor.userId } }, { class: { teacher: { user_id: actor.userId } } },
        ] } : {}) },
        select: { id: true, date: true, start_time: true, status: true,
            teacher: { select: { user_id: true } }, class: { select: { id: true, status: true, grades_locked_at: true } } },
    });
    if (!session?.class) throw new ApiError(404, 'Không tìm thấy buổi học trong phạm vi phụ trách.');
    const assigned = actor.role === 'admin' || session.teacher?.user_id === actor.userId;
    const blockReason = session.status === 'cancelled' || session.class.status === 'cancelled'
        ? 'Buổi học hoặc lớp đã hủy.'
        : session.class.grades_locked_at ? lockedMessage
        : !assigned
            ? 'Chỉ giáo viên dạy buổi này mới nhập được điểm.'
            : scheduleMoment(session.date, session.start_time) > new Date() ? 'Có thể nhập điểm khi buổi học bắt đầu.' : null;
    return { ...session, class: session.class, blockReason, assigned };
}

const lockClassRow = (tx: Tx, classId: number) =>
    tx.$queryRaw`SELECT id FROM classes WHERE id = ${classId} AND tenant_id = ${currentTenantId()} FOR UPDATE`;

async function saveResults(tx: Tx, actor: AcademicActor, target: {
    classId: number; type: GradeType; scheduleId: number | null; date: Date;
}, input: unknown) {
    const parsed = gradeBatch.safeParse(input);
    if (!parsed.success) throw new ApiError(400, 'Điểm phải từ 0 đến 10, nhận xét tối đa 500 ký tự và mỗi học viên chỉ xuất hiện một lần.');
    const { results } = parsed.data;
    const tenantId = currentTenantId();
    const count = await tx.classEnrollment.count({ where: { tenant_id: tenantId, class_id: target.classId, status: enrollmentStatus,
        student_id: { in: results.map(row => row.student_id) } } });
    if (count !== results.length) throw new ApiError(400, 'Có học viên không thuộc danh sách ghi danh của lớp.');

    // A class row lock serializes writes to its grade slots. Keep older legacy tests intact.
    const where = { tenant_id: tenantId, class_id: target.classId, type: target.type, schedule_id: target.scheduleId };
    const test = await tx.test.findFirst({ where, orderBy: { id: 'desc' } }) ?? await tx.test.create({
        data: { ...where, name: gradeLabels[target.type], test_date: target.date, max_score: 10 },
    });
    const max = test.max_score ?? 10;
    if (!Number.isFinite(max) || max <= 0) throw new ApiError(409, 'Thang điểm của bài kiểm tra chưa hợp lệ.');
    if (!test.test_date) await tx.test.update({ where: { id: test.id }, data: { test_date: target.date } });
    const values = results.map(row => Prisma.sql`(
        ${tenantId}, ${test.id}, ${row.student_id}, ${row.score === null || max === 10 ? row.score : row.score / 10 * max}::double precision,
        ${row.feedback || null}, ${actor.userId}, CURRENT_TIMESTAMP
    )`);
    await tx.$executeRaw(Prisma.sql`
        INSERT INTO test_results (tenant_id, test_id, student_id, score, feedback, updated_by, "updatedAt")
        VALUES ${Prisma.join(values)}
        ON CONFLICT (test_id, student_id) DO UPDATE SET score = EXCLUDED.score, feedback = EXCLUDED.feedback,
            updated_by = EXCLUDED.updated_by, "updatedAt" = EXCLUDED."updatedAt"
        WHERE (test_results.score, test_results.feedback) IS DISTINCT FROM (EXCLUDED.score, EXCLUDED.feedback)
    `);
}

/** One student's grades in one class; the caller has already checked access. */
async function studentResults(tx: Tx, classId: number, studentId: number) {
    const [item, tests] = await Promise.all([
        tx.class.findFirst({ where: { id: classId, tenant_id: currentTenantId() }, select: { grades_locked_at: true } }),
        gradeTests(tx, classId),
    ]);
    const grade = (test?: TestWithResults) => resultsByStudent(test).get(studentId) ?? { score: null, feedback: null };
    return {
        locked: !!item?.grades_locked_at,
        average: continuousAverages(tests).get(studentId) ?? null,
        midterm: grade(tests.find(test => test.type === 'midterm')),
        final: grade(tests.find(test => test.type === 'final')),
        continuous: tests.filter(test => test.type === 'continuous' && test.schedule?.status !== 'cancelled')
            .map(test => ({ id: test.id, date: classDateDay(test.schedule?.date ?? test.test_date),
                start_time: test.schedule?.start_time ?? null, ...grade(test) }))
            .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')
                || (b.start_time?.getTime() ?? 0) - (a.start_time?.getTime() ?? 0) || b.id - a.id),
    };
}

export const gradebookService = {
    session: (scheduleId: number, actor: AcademicActor) => withTenantTx(async tx => {
        const session = await staffSession(tx, scheduleId, actor);
        const students = await roster(tx, session.class.id);
        const test = await tx.test.findFirst({ where: { tenant_id: currentTenantId(), schedule_id: scheduleId }, include: testInclude });
        const grades = resultsByStudent(test ?? undefined);
        return { can_edit: !session.blockReason, block_reason: session.blockReason,
            rows: students.map(student => ({ student_id: student.id, full_name: student.full_name,
                ...(grades.get(student.id) ?? { score: null, feedback: null }) })) };
    }),

    saveSession: (scheduleId: number, actor: AcademicActor, input: unknown) => withTenantTx(async tx => {
        const target = await staffSession(tx, scheduleId, actor);
        const tenantId = currentTenantId();
        await lockClassRow(tx, target.class.id);
        await tx.$queryRaw`SELECT id FROM schedules WHERE id = ${scheduleId} AND tenant_id = ${tenantId} FOR UPDATE`;
        const session = await staffSession(tx, scheduleId, actor);
        if (!session.assigned) throw new ApiError(403, 'Bạn không được phân công buổi học này.');
        if (session.blockReason || session.class.id !== target.class.id) throw new ApiError(409, session.blockReason || 'Lớp của buổi học đã thay đổi.');
        await saveResults(tx, actor, { classId: session.class.id, type: 'continuous', scheduleId, date: session.date }, input);
    }),

    class: (classId: number, actor: AcademicActor) => withTenantTx(async tx => {
        const item = await staffClass(tx, classId, actor);
        const [students, tests] = await Promise.all([roster(tx, classId), gradeTests(tx, classId)]);
        const midterm = resultsByStudent(tests.find(test => test.type === 'midterm'));
        const final = resultsByStudent(tests.find(test => test.type === 'final'));
        const averages = continuousAverages(tests);
        const missing = students.filter(student => final.get(student.id)?.score == null).length;
        const deadline = gradeLockDeadline(item.end_date);
        const locked = !!item.grades_locked_at;
        const overdue = item.status === 'completed' && !locked && !!deadline && deadline < vietnamClassDay();
        const lockedBy = item.grades_locked_by
            ? await tx.user.findFirst({ where: { id: item.grades_locked_by, tenant_id: currentTenantId() }, select: { full_name: true } })
            : null;
        const editBlock = formalEditBlock(item);
        const lockReason = lockBlock(item, missing);
        const teacher = item.teacher?.user;
        return { can_edit: !editBlock, edit_block_reason: editBlock, deadline, overdue,
            locked: item.grades_locked_at ? { at: item.grades_locked_at, by_name: lockedBy?.full_name ?? null } : null,
            can_lock: !lockReason, lock_block_reason: lockReason,
            can_unlock: actor.role === 'admin' && locked,
            can_remind: actor.role === 'admin' && item.status === 'completed' && !locked
                && teacher?.role === 'teacher' && teacher.is_active,
            rows: students.map(student => ({ student_id: student.id, full_name: student.full_name,
                average: averages.get(student.id) ?? null,
                midterm: midterm.get(student.id) ?? { score: null, feedback: null },
                final: final.get(student.id) ?? { score: null, feedback: null } })) };
    }),

    saveClass: (classId: number, type: FormalGrade, actor: AcademicActor, input: unknown) => withTenantTx(async tx => {
        await staffClass(tx, classId, actor);
        await lockClassRow(tx, classId);
        const item = await staffClass(tx, classId, actor);
        const block = formalEditBlock(item);
        if (block) throw new ApiError(409, block);
        await saveResults(tx, actor, { classId, type, scheduleId: null, date: new Date(vietnamClassDay()) }, input);
    }),

    lock: (classId: number, actor: AcademicActor) => withTenantTx(async tx => {
        await staffClass(tx, classId, actor);
        await lockClassRow(tx, classId);
        const item = await staffClass(tx, classId, actor);
        const block = lockBlock(item, await missingFinal(tx, classId));
        if (block) throw new ApiError(409, block);
        await tx.class.update({ where: { id: classId }, data: { grades_locked_at: new Date(), grades_locked_by: actor.userId } });
    }),

    unlock: (classId: number, actor: AcademicActor) => withTenantTx(async tx => {
        await lockClassRow(tx, classId);
        const item = await staffClass(tx, classId, actor);
        if (!item.grades_locked_at) throw new ApiError(409, 'Sổ điểm chưa khóa.');
        await tx.class.update({ where: { id: classId }, data: { grades_locked_at: null, grades_locked_by: null } });
        const teacher = item.teacher?.user;
        if (teacher?.role === 'teacher' && teacher.is_active && teacher.id !== actor.userId) await tx.notification.create({ data: {
            user_id: teacher.id, type: 'general', title: 'Sổ điểm đã được mở khóa',
            message: `Admin đã mở khóa sổ điểm lớp ${item.name}. Hãy cập nhật điểm và khóa lại sau khi hoàn tất.`,
            link: gradebookLink(classId),
        } });
    }),

    /** Signed-in student's own grades. */
    student: (classId: number, userId: number) => withTenantTx(async tx => {
        const enrollment = await tx.classEnrollment.findFirst({
            where: { tenant_id: currentTenantId(), class_id: classId, student: { user_id: userId }, status: enrollmentStatus },
            select: { student_id: true },
        });
        if (!enrollment) throw new ApiError(404, 'Không tìm thấy kết quả của bạn trong lớp này.');
        return studentResults(tx, classId, enrollment.student_id);
    }),

    /** A student's grades in a class the admin or the class teacher can see. */
    studentForStaff: (studentId: number, classId: number, actor: AcademicActor) => withTenantTx(async tx => {
        await staffClass(tx, classId, actor);
        const enrollment = await tx.classEnrollment.findFirst({
            where: { tenant_id: currentTenantId(), class_id: classId, student_id: studentId, status: enrollmentStatus },
            select: { student_id: true },
        });
        if (!enrollment) throw new ApiError(404, 'Học viên không có kết quả trong lớp này.');
        return studentResults(tx, classId, studentId);
    }),
};
