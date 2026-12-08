import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminPrisma } from '../src/database/admin-db';
import { runWithTenant } from '../src/database/tenant-context';
import type { UserRole } from '../src/generated/prisma';
import { finalGradeReminderService } from '../src/services/finalGradeReminder.service';
import { gradeLockDeadline, gradeLockDueSoonOnOrBefore, gradeLockOverdueBefore } from '../src/utils/gradebook';
import { generateToken } from '../src/utils/jwt.util';
import { cleanupTenants, client, setupTenants, type TestTenant } from './helpers';

const day = (value: string) => new Date(`${value}T00:00:00Z`);
const grades = (...rows: [number, number | null, string?][]) => ({
  results: rows.map(([student_id, score, feedback]) => ({ student_id, score, feedback: feedback ?? null })),
});

describe('Gradebook', () => {
  const subs = ['test-gradebook', 'test-gradebook-other'];
  let tenant: TestTenant, otherTenant: TestTenant;
  let owner: Awaited<ReturnType<typeof createTeacher>>, substitute: typeof owner, outside: typeof owner;
  let first: Awaited<ReturnType<typeof createStudent>>, second: typeof first, dropped: typeof first;
  let classId: number, otherClassId: number, upcomingClassId: number, scheduleId: number, cancelledId: number, futureId: number;

  async function createUser(role: UserRole, name: string) {
    const user = await adminPrisma.user.create({ data: {
      tenant_id: tenant.id, full_name: name, email: `${name}@example.test`, password_hash: 'unused', role,
    } });
    const token = generateToken({ userId: user.id, email: user.email, role, tenantId: tenant.id, scope: 'tenant' });
    return { id: user.id, api: client({ ...tenant, token }) };
  }

  async function createTeacher(name: string) {
    const user = await createUser('teacher', name);
    const teacher = await adminPrisma.teacher.create({ data: { tenant_id: tenant.id, user_id: user.id, full_name: name } });
    return { ...user, teacherId: teacher.id };
  }

  async function createStudent(name: string, status: 'active' | 'completed' | 'dropped') {
    const user = await createUser('student', name);
    const student = await adminPrisma.student.create({ data: { tenant_id: tenant.id, user_id: user.id, full_name: name } });
    await adminPrisma.classEnrollment.create({ data: { tenant_id: tenant.id, class_id: classId, student_id: student.id, status } });
    return { ...user, studentId: student.id };
  }

  beforeAll(async () => {
    const tenants = await setupTenants(subs);
    [tenant, otherTenant] = subs.map(sub => tenants[sub]);
    owner = await createTeacher('owner');
    substitute = await createTeacher('substitute');
    outside = await createTeacher('outside');
    const classData = { tenant_id: tenant.id, name: 'Gradebook class', status: 'completed' as const,
      teacher_id: owner.teacherId, start_date: day('2020-01-01'), end_date: day('2020-03-20') };
    classId = (await adminPrisma.class.create({ data: classData })).id;
    otherClassId = (await adminPrisma.class.create({ data: { ...classData, name: 'Other class' } })).id;
    upcomingClassId = (await adminPrisma.class.create({ data: { ...classData, name: 'Upcoming class', status: 'upcoming',
      start_date: day('2099-01-01'), end_date: day('2099-03-01') } })).id;
    first = await createStudent('first', 'active');
    second = await createStudent('second', 'completed');
    dropped = await createStudent('dropped', 'dropped');
    const session = { tenant_id: tenant.id, class_id: classId, teacher_id: substitute.teacherId, date: day('2020-02-17') };
    scheduleId = (await adminPrisma.schedule.create({ data: { ...session, status: 'completed' } })).id;
    cancelledId = (await adminPrisma.schedule.create({ data: { ...session, status: 'cancelled' } })).id;
    futureId = (await adminPrisma.schedule.create({ data: { ...session, date: day('2099-02-17') } })).id;
  });
  afterAll(() => cleanupTenants(subs));

  it('enforces class, session and tenant scope, and writes each batch atomically', async () => {
    const url = `/api/schedules/${scheduleId}/grades`;
    expect((await owner.api.get(url)).body.data.can_edit).toBe(false);
    expect((await owner.api.put(url, grades([first.studentId, 9]))).status).toBe(403);
    expect((await outside.api.get(url)).status).toBe(404);
    expect((await client(otherTenant).get(url)).status).toBe(404);
    expect((await substitute.api.put(url, grades([first.studentId, 0], [dropped.studentId, 5]))).status).toBe(400);
    expect((await substitute.api.put(url, grades([first.studentId, 11]))).status).toBe(400);
    expect((await substitute.api.put(url, grades([first.studentId, 2], [first.studentId, 3]))).status).toBe(400);
    expect(await adminPrisma.test.count({ where: { schedule_id: scheduleId } })).toBe(0);
    expect((await substitute.api.put(url, grades([first.studentId, 0, 'Review'], [second.studentId, 8.25]))).status).toBe(200);
    expect((await client(tenant).put(url, grades([second.studentId, 9]))).status).toBe(200);
    expect((await client(tenant).get(url)).body.data.rows).toEqual([
      expect.objectContaining({ student_id: first.studentId, score: 0, feedback: 'Review' }),
      expect.objectContaining({ student_id: second.studentId, score: 9 }),
    ]);
    expect(await adminPrisma.test.count({ where: { schedule_id: scheduleId } })).toBe(1);
    expect(await adminPrisma.testResult.findFirst({ where: { test: { schedule_id: scheduleId }, student_id: second.studentId } }))
      .toMatchObject({ updated_by: tenant.adminUserId, updatedAt: expect.any(Date) });
    for (const id of [cancelledId, futureId]) {
      expect((await client(tenant).put(`/api/schedules/${id}/grades`, grades([first.studentId, 8]))).status).toBe(409);
    }
    await expect(adminPrisma.test.create({ data: { tenant_id: tenant.id, class_id: otherClassId, schedule_id: cancelledId,
      name: 'Invalid', type: 'continuous' } })).rejects.toMatchObject({ code: 'P2003' });
  });

  it('returns only the signed-in student’s scores and preserves a cleared score as null', async () => {
    const url = `/api/schedules/${scheduleId}/grades`;
    expect((await substitute.api.put(url, grades([first.studentId, 8], [second.studentId, 9]))).status).toBe(200);
    expect((await substitute.api.put(url, grades([second.studentId, null]))).status).toBe(200);
    const get = (id: number) => `/api/students/me/grades?class_id=${id}`;
    const firstResult = await first.api.get(get(classId));
    expect(firstResult.body.data).toMatchObject({ average: 8, locked: false });
    expect(firstResult.body.data.continuous).toEqual([expect.objectContaining({ score: 8, date: '2020-02-17' })]);
    const secondResult = await second.api.get(get(classId));
    expect(secondResult.body.data.continuous).toEqual([expect.objectContaining({ score: null })]);
    expect((await first.api.get(get(otherClassId))).status).toBe(404);
    expect((await first.api.get(`/api/classes/${classId}/grades`)).status).toBe(403);
    expect((await first.api.put(url, grades([first.studentId, 10]))).status).toBe(403);
  });

  it('tracks unlocked gradebooks, ignores dropped students and deduplicates automatic reminders', async () => {
    const url = `/api/classes/${classId}/grades`;
    const reminder = `${url}/remind`;
    const work = '/api/dashboard/work?category=grade_lock&view=list';
    const admin = client(tenant);
    expect((await substitute.api.put(`${url}/final`, grades([first.studentId, 0]))).status).toBe(404);
    expect((await owner.api.put(`${url}/midterm`, grades([first.studentId, 7]))).status).toBe(200);
    expect((await owner.api.put(`${url}/final`, grades([first.studentId, 0]))).status).toBe(200);
    expect((await owner.api.post(reminder)).status).toBe(403);
    expect((await admin.get(work)).body.data.items).toEqual([
      expect.objectContaining({ id: `class:${classId}`, reason: 'Còn 1 học viên chưa có điểm cuối khóa.', remind_class_id: classId }),
    ]);
    expect((await owner.api.get(work)).body.data.items).toEqual([
      expect.objectContaining({ id: `class:${classId}`, reason: 'Quá hạn · Còn 1 học viên chưa có điểm cuối khóa.' }),
    ]);
    expect((await owner.api.get(work)).body.data.items[0].remind_class_id).toBeUndefined();
    const scan = () => runWithTenant(tenant.id, () => finalGradeReminderService.send(classId, true));
    expect((await Promise.all([scan(), scan()])).filter(result => result.sent)).toHaveLength(1);
    expect((await admin.post(reminder)).body.data.sent).toBe(false);
    const notice = await adminPrisma.notification.findFirst({ where: { tenant_id: tenant.id, user_id: owner.id } });
    expect(notice).toMatchObject({ title: 'Quá hạn khóa sổ điểm', link: `/lms/classes/${classId}?tab=grades&missing=final`,
      message: 'Lớp Gradebook class đã quá hạn khóa sổ điểm (03/04/2020). Còn 1 học viên chưa có điểm cuối khóa.' });
    expect((await admin.put(`${url}/final`, grades([second.studentId, 9]))).status).toBe(200);
    // Complete grades alone do not clear the work item: the gradebook still has to be locked.
    expect((await admin.get(work)).body.data.items).toEqual([
      expect.objectContaining({ id: `class:${classId}`, reason: 'Đã đủ điểm cuối khóa, chỉ cần khóa sổ điểm.' }),
    ]);
  });

  it('locks the gradebook for everyone until an admin unlocks it', async () => {
    const url = `/api/classes/${classId}/grades`;
    const admin = client(tenant);
    expect((await owner.api.get(url)).body.data).toMatchObject({ can_lock: true, can_unlock: false, locked: null });
    expect((await substitute.api.post(`${url}/lock`)).status).toBe(404);
    expect((await owner.api.post(`${url}/lock`)).status).toBe(200);
    expect((await owner.api.post(`${url}/lock`)).status).toBe(409);
    const locked = (await owner.api.get(url)).body.data;
    expect(locked).toMatchObject({ can_edit: false, can_lock: false, can_unlock: false, can_remind: false,
      locked: { by_name: 'owner' } });
    expect((await admin.get(url)).body.data.can_unlock).toBe(true);
    expect((await owner.api.put(`${url}/final`, grades([first.studentId, 5]))).status).toBe(409);
    expect((await admin.put(`${url}/midterm`, grades([first.studentId, 5]))).status).toBe(409);
    expect((await substitute.api.put(`/api/schedules/${scheduleId}/grades`, grades([first.studentId, 5]))).status).toBe(409);
    expect((await substitute.api.get(`/api/schedules/${scheduleId}/grades`)).body.data.can_edit).toBe(false);
    expect((await first.api.get(`/api/students/me/grades?class_id=${classId}`)).body.data.locked).toBe(true);
    expect((await admin.get('/api/dashboard/work?category=grade_lock&view=list')).body.data.items
      .some((item: { id: string }) => item.id === `class:${classId}`)).toBe(false);
    expect((await admin.post(`${url}/remind`)).body.data.sent).toBe(false);

    expect((await owner.api.delete(`${url}/lock`)).status).toBe(403);
    expect((await admin.delete(`${url}/lock`)).status).toBe(200);
    expect((await admin.delete(`${url}/lock`)).status).toBe(409);
    expect(await adminPrisma.notification.findFirst({ where: { tenant_id: tenant.id, user_id: owner.id,
      title: 'Sổ điểm đã được mở khóa' } })).toMatchObject({ link: `/lms/classes/${classId}?tab=grades` });
    expect((await owner.api.put(`${url}/final`, grades([first.studentId, 6]))).status).toBe(200);
  });

  it('refuses midterm and final grades and locking before the class starts', async () => {
    await adminPrisma.classEnrollment.create({ data: { tenant_id: tenant.id, class_id: upcomingClassId,
      student_id: first.studentId, status: 'active' } });
    const url = `/api/classes/${upcomingClassId}/grades`;
    expect((await owner.api.get(url)).body.data).toMatchObject({ can_edit: false, can_lock: false,
      edit_block_reason: 'Có thể nhập điểm giữa khóa và cuối khóa khi lớp bắt đầu.',
      lock_block_reason: 'Chỉ khóa sổ điểm khi lớp đã kết thúc.' });
    for (const type of ['midterm', 'final']) {
      expect((await owner.api.put(`${url}/${type}`, grades([first.studentId, 8]))).status).toBe(409);
    }
    expect((await owner.api.post(`${url}/lock`)).status).toBe(409);
  });

  it('lets the admin and the class teacher read one student’s grades', async () => {
    const path = (studentId: number, id = classId) => `/api/students/${studentId}/grades?class_id=${id}`;
    expect((await client(tenant).get(path(first.studentId))).body.data).toMatchObject({
      average: 8, midterm: { score: 7 }, final: { score: 6 }, locked: false,
    });
    expect((await owner.api.get(path(first.studentId))).status).toBe(200);
    expect((await outside.api.get(path(first.studentId))).status).toBe(404);
    expect((await owner.api.get(path(dropped.studentId))).status).toBe(404);
    expect((await first.api.get(path(first.studentId))).status).toBe(403);
    expect((await client(otherTenant).get(path(first.studentId))).status).toBe(404);
  });

  it('sends a manual reminder and suppresses another reminder within 24 hours', async () => {
    await adminPrisma.classEnrollment.create({ data: { tenant_id: tenant.id, class_id: otherClassId,
      student_id: first.studentId, status: 'active' } });
    const reminder = `/api/classes/${otherClassId}/grades/remind`;
    const admin = client(tenant);
    const pending = async () => (await runWithTenant(tenant.id, () => finalGradeReminderService.pendingAutomatic(new Date())))
      .some(item => item.id === otherClassId);
    expect(await pending()).toBe(true);
    expect((await admin.post(reminder)).body.data.sent).toBe(true);
    expect((await admin.post(reminder)).body.data.sent).toBe(false);
    expect(await pending()).toBe(false);
  });

  it('calculates the 14-day lock deadline and reminder window using the date in Vietnam', () => {
    expect(gradeLockDeadline(day('2026-11-20'))).toBe('2026-12-04');
    expect(gradeLockOverdueBefore(new Date('2026-12-04T16:59:59Z'))).toBe('2026-11-20');
    expect(gradeLockOverdueBefore(new Date('2026-12-04T17:00:00Z'))).toBe('2026-11-21');
    // Three days before the 2026-12-04 deadline the class that ended on 2026-11-20 enters the reminder window.
    expect(gradeLockDueSoonOnOrBefore(new Date('2026-12-01T00:00:00Z'))).toBe('2026-11-20');
  });
});
