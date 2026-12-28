import { Prisma } from '../generated/prisma';
import { prisma, withTenantTx } from '../database/db';
import { currentTenantId } from '../database/tenant-context';
import { invoiceService } from './invoice.service';
import { LEAD_ACTIVE_STATUSES, leadCareCutoff, leadNeedsCareWhere, LEAD_ACTIVITY_LABELS } from '../constants/leadWorkflow';
import { LEAD_SOURCES } from '../constants/leadSources';
import { dropoutRiskRepository, dropoutAttention } from '../repositories/dropoutRisk.repository';
import { invoiceBalance, invoiceRemainingSql, moneyCents } from '../utils/billing';
import { presentLeadActivity } from '../utils/leadEmail';
import { vietnamClassDay } from '../utils/classStatus';
import { scheduleMoment } from '../utils/classScheduling';
import { sessionChangeInfo } from '../utils/sessionChanges';
import { studentClassProgress } from '../utils/studentProgress';
import { summarizeAttendance, attendanceStatsScheduleWhere } from '../utils/attendanceSummary';

type Role = 'admin' | 'sale' | 'teacher' | 'student';
type AlertType = 'info' | 'warning' | 'error';

const toNumber = (value: Prisma.Decimal | number | null | undefined) => {
  if (value === null || value === undefined) return 0;
  return typeof value === 'number' ? value : Number(value);
};

// Schedule.date is a database DATE, represented as UTC midnight by Prisma.
const startOfDay = (date: Date) => new Date(`${vietnamClassDay(date)}T00:00:00Z`);
const addDays = (date: Date, days: number) => {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
};

const monthLabel = (date: Date) => `T${date.getMonth() + 1}/${date.getFullYear()}`;
const leadSourceLabel = (source: string | null) => LEAD_SOURCES.find(item => item.value === source)?.label || source || 'Khác';

const leadMonthRange = (now: Date) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = Number(parts.find(part => part.type === 'year')!.value);
  const month = Number(parts.find(part => part.type === 'month')!.value);
  const start = new Date(Date.UTC(year, month - 1, 1) - 7 * 3_600_000);
  const end = new Date(Date.UTC(year, month, 1) - 7 * 3_600_000);
  const firstDay = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { start, end, link: `/crm/leads?date_from=${firstDay}&date_to=${lastDay}` };
};

/** `count` tháng gần nhất, tháng hiện tại ở cuối; mốc theo giờ địa phương của server như trước. */
const lastMonths = (now: Date, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const start = new Date(now.getFullYear(), now.getMonth() - (count - 1 - index), 1);
    return { start, end: new Date(start.getFullYear(), start.getMonth() + 1, 1), month: monthLabel(start) };
  });

interface ActivityView {
  id: number;
  type: string;
  content: string | null;
  createdAt: Date;
  user: { full_name: string } | null;
  lead: { id: number; full_name: string };
}

interface AdminOverviewRow {
  new_leads: number;
  total_leads: number;
  converted_leads: number;
  stale_leads: number;
  active_students: number;
  full_classes: number;
  debts: number;
  /** Doanh thu từng tháng, cùng thứ tự với `lastMonths`. */
  revenue: number[];
  sources: { lead_source: string | null; value: number }[];
  activities: (Omit<ActivityView, 'createdAt'> & { createdAt: string })[];
}

const activityInclude = {
  user: { select: { full_name: true } },
  lead: { select: { id: true, full_name: true } },
} satisfies Prisma.LeadActivityInclude;

const mapActivity = (activity: ActivityView) => {
  const visible = presentLeadActivity(activity);
  const content = visible.email_delivery === 'accepted'
    ? visible.content?.split('\n')[1] : visible.content;
  return {
    id: String(activity.id),
    actor: activity.user?.full_name || 'Hệ thống',
    text: `${LEAD_ACTIVITY_LABELS[activity.type as keyof typeof LEAD_ACTIVITY_LABELS] || activity.type} · ${activity.lead.full_name}${content ? ` - ${content}` : ''}`,
    time: activity.createdAt,
    action: `/crm/leads/${activity.lead.id}`,
  };
};

const emptyOverview = (role: Role) => ({
  role,
  kpis: {},
  charts: {},
  alerts: [],
  activities: [],
  lists: {},
});

/** Học viên cần quan tâm; phạm vi theo vai trò đã được `getSnapshots` giới hạn. */
const attentionView = (snapshots: Awaited<ReturnType<typeof dropoutRiskRepository.getSnapshots>>, limit = 5) => {
  const rows = dropoutAttention(snapshots);
  return {
    supportCases: rows.length,
    attentionStudents: rows.slice(0, limit).map((item) => ({
      id: `${item.class_id}:${item.student_id}`, name: item.full_name, className: item.class_name, risk: item,
      action: `/lms/students/${item.student_id}?tab=classes&risk_class=${item.class_id}`,
    })),
  };
};

class DashboardService {
  async getOverview(userId: number, role: Role) {
    switch (role) {
      case 'admin':
        return this.getAdminOverview(userId);
      case 'sale':
        return this.getSaleOverview(userId);
      case 'teacher':
        return this.getTeacherOverview(userId);
      case 'student':
        return this.getStudentOverview(userId);
      default:
        return emptyOverview(role);
    }
  }

  /**
   * Số liệu CRM/tài chính gộp trong một câu SQL, chạy trong transaction gắn tenant. Cảnh báo Dropout
   * dùng nguồn đọc chung theo từng học viên/lớp. Mỗi truy vấn đi qua `prisma` tự bọc
   * BEGIN + set_config + COMMIT (mỗi câu là một lượt đi về DB), nên ~17 truy vấn riêng lẻ (74 câu SQL)
   * được gộp lại. Điều kiện `tenant_id` viết rõ để planner dùng index; RLS vẫn là lớp bảo vệ chính.
   */
  private async getAdminOverview(userId: number) {
    const now = new Date();
    const months = lastMonths(now, 6);
    const thisMonth = months[months.length - 1];
    const staleBefore = leadCareCutoff(now);
    const leadMonth = leadMonthRange(now);
    const tenantId = currentTenantId();

    const monthSums = months.map(
      (m, i) => Prisma.sql`COALESCE(sum(amount) FILTER (WHERE paid_at >= ${m.start} AND paid_at < ${m.end}), 0) AS ${Prisma.raw(`m${i}`)}`
    );
    const monthColumns = Prisma.join(months.map((_, i) => Prisma.raw(`m${i}`)));

    const [row, snapshots] = await Promise.all([withTenantTx(
      async (tx) => {
        const [row] = await tx.$queryRaw<AdminOverviewRow[]>`
          WITH rev AS (
            SELECT ${Prisma.join(monthSums)} FROM payment_transactions
            WHERE tenant_id = ${tenantId} AND paid_at >= ${months[0].start} AND paid_at < ${thisMonth.end}
          )
          SELECT
            (SELECT count(*) FROM leads WHERE tenant_id = ${tenantId}
               AND "createdAt" >= ${leadMonth.start} AND "createdAt" < ${leadMonth.end})::int AS new_leads,
            (SELECT count(*) FROM leads WHERE tenant_id = ${tenantId})::int AS total_leads,
            (SELECT count(*) FROM leads WHERE tenant_id = ${tenantId} AND status = 'enrolled')::int AS converted_leads,
            (SELECT count(*) FROM leads WHERE tenant_id = ${tenantId}
               AND status::text IN (${Prisma.join(LEAD_ACTIVE_STATUSES)})
               AND (last_contacted IS NULL OR last_contacted < ${staleBefore}))::int AS stale_leads,
            (SELECT count(*) FROM students WHERE tenant_id = ${tenantId} AND status = 'active')::int AS active_students,
            (SELECT count(*) FROM classes c
               WHERE c.tenant_id = ${tenantId} AND c.max_students > 0 AND c.status IN ('ongoing', 'upcoming')
                 AND (SELECT count(*) FROM class_enrollments e WHERE e.class_id = c.id AND e.status = 'active')
                     >= 0.8 * c.max_students)::int AS full_classes,
            (SELECT count(*) FROM invoices i
               WHERE i.tenant_id = ${tenantId} AND i.status NOT IN ('cancelled', 'refunded')
                 AND ${invoiceRemainingSql(tenantId, now)} > 0
            )::int AS debts,
            (SELECT json_build_array(${monthColumns}) FROM rev) AS revenue,
            (SELECT COALESCE(json_agg(json_build_object('lead_source', g.lead_source, 'value', g.value) ORDER BY g.named DESC), '[]'::json)
               FROM (SELECT lead_source, count(*)::int AS value, count(lead_source) AS named
                     FROM leads WHERE tenant_id = ${tenantId} GROUP BY lead_source) g) AS sources,
            (SELECT COALESCE(json_agg(json_build_object(
                      'id', a.id, 'type', a.type, 'content', a.content, 'createdAt', a."createdAt",
                      'user', CASE WHEN u.id IS NULL THEN NULL ELSE json_build_object('full_name', u.full_name) END,
                      'lead', json_build_object('id', l.id, 'full_name', l.full_name)
                    ) ORDER BY a."createdAt" DESC), '[]'::json)
               FROM (SELECT id, type, content, "createdAt", user_id, lead_id FROM lead_activities
                     WHERE tenant_id = ${tenantId} ORDER BY "createdAt" DESC LIMIT 5) a
               JOIN leads l ON l.id = a.lead_id
               LEFT JOIN users u ON u.id = a.user_id) AS activities`;
        return row;
      },
      // Chờ được kết nối lâu hơn mặc định 2s khi FE bắn nhiều request cùng lúc lúc tải trang.
      { maxWait: 10_000, timeout: 15_000 }
    ), dropoutRiskRepository.getSnapshots({ userId, role: 'admin' })]);

    const revenueLast6Months = months.map((m, i) => ({ month: m.month, revenue: toNumber(row.revenue[i]) }));
    const attention = attentionView(snapshots);
    const highRiskCount = snapshots.filter(item => item.risk_level === 'high').length;

    return {
      role: 'admin' as const,
      links: { newLeads: leadMonth.link, conversionRate: '/crm/leads?tab=funnel', dropoutAttention: '/ai/predictions?risk_level=attention' },
      kpis: {
        newLeads: row.new_leads,
        conversionRate: row.total_leads ? Math.round(row.converted_leads / row.total_leads * 1000) / 10 : 0,
        activeStudents: row.active_students,
        monthRevenue: revenueLast6Months[revenueLast6Months.length - 1].revenue,
        supportCases: attention.supportCases,
      },
      charts: {
        revenueLast6Months,
        leadSources: row.sources.map((s) => ({ name: leadSourceLabel(s.lead_source), value: s.value })),
      },
      alerts: [
        { id: 'risk-students', type: 'warning' as AlertType, count: highRiskCount, title: `${highRiskCount} trường hợp cần liên hệ theo lớp`, action: '/ai/predictions?risk_level=high' },
        { id: 'debts', type: 'error' as AlertType, title: `${row.debts} học phí quá hạn/chưa thu`, action: '/finance/debts' },
        { id: 'full-classes', type: 'info' as AlertType, count: row.full_classes, title: `${row.full_classes} lớp sắp đầy (≥80% sĩ số)`, action: '/lms/classes' },
        { id: 'stale-leads', type: 'warning' as AlertType, title: `${row.stale_leads} lead cần chăm sóc: chưa liên hệ hoặc đã quá 3 ngày`, action: '/crm/leads?needs_care=true' },
      ],
      activities: row.activities.map((a) => mapActivity({ ...a, createdAt: new Date(a.createdAt) })),
      lists: { attentionStudents: attention.attentionStudents },
    };
  }

  private async getSaleOverview(userId: number) {
    const now = new Date();
    const careWhere: Prisma.LeadWhereInput = { assigned_to: userId, ...leadNeedsCareWhere(now) };
    const [myLeads, converted, needsCare, newLeads, careLeads, debts, activities, snapshots] = await Promise.all([
      prisma.lead.count({ where: { assigned_to: userId } }),
      prisma.lead.count({ where: { assigned_to: userId, status: 'enrolled' } }),
      prisma.lead.count({ where: careWhere }),
      prisma.lead.findMany({
        where: { assigned_to: userId, status: 'new' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 5,
      }),
      prisma.lead.findMany({
        where: careWhere,
        orderBy: [{ last_contacted: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }, { id: 'asc' }],
        take: 5,
      }),
      invoiceService.getDebts({ userId, role: 'sale' }),
      this.getRecentActivities(userId),
      dropoutRiskRepository.getSnapshots({ userId, role: 'sale' }),
    ]);
    // Sale không mở được trang Cảnh báo bỏ học nên nhận đủ danh sách, FE tự phân trang.
    const attention = attentionView(snapshots, snapshots.length);

    const totalDebt = debts.reduce((sum, item: any) => sum + moneyCents(item.debt_amount), 0) / 100;
    const priorityLeads = newLeads.map((lead) => ({
      id: lead.id,
      name: lead.full_name,
      phone: lead.phone,
      source: leadSourceLabel(lead.lead_source),
    }));

    return {
      role: 'sale' as const,
      links: { myLeads: '/crm/leads', needsCare: '/crm/leads?needs_care=true', conversionRate: '/crm/leads?tab=funnel', debtToCollect: '/finance/debts' },
      kpis: {
        myLeads,
        needsCare,
        conversionRate: myLeads ? Math.round(converted / myLeads * 1000) / 10 : 0,
        debtToCollect: totalDebt,
        debtCases: debts.length,
        supportCases: attention.supportCases,
      },
      charts: {},
      alerts: [],
      activities,
      lists: {
        priorityLeads,
        careLeads: careLeads.map((lead) => ({
          id: lead.id,
          name: lead.full_name,
          reason: lead.last_contacted ? 'Đã quá 3 ngày chưa liên hệ' : 'Chưa từng liên hệ',
          last_contacted: lead.last_contacted,
        })),
        paymentIssues: debts.slice(0, 5).map((item: any) => ({
          id: item.invoice_id,
          invoiceNo: item.invoice_no,
          name: item.student?.full_name,
          phone: item.student?.phone,
          status: item.collection_status,
          amount: item.debt_amount,
          overdue: item.days_overdue,
          action: `/finance/payments?invoice_id=${item.invoice_id}`,
        })),
        upsell: [],
        attentionStudents: attention.attentionStudents,
      },
    };
  }

  private async getTeacherOverview(userId: number) {
    const now = new Date();
    const todayStart = startOfDay(now);
    const todayEnd = addDays(todayStart, 1);
    const weekEnd = addDays(todayStart, 7);

    const teacher = await prisma.teacher.findUnique({ where: { user_id: userId } });
    if (!teacher) return emptyOverview('teacher');

    const [classes, todaySchedules, weekSchedules, attendances, snapshots, materials] = await Promise.all([
      prisma.class.findMany({
        where: { teacher_id: teacher.id, status: { in: ['ongoing', 'upcoming'] } },
        include: { classEnrollments: { where: { status: 'active' } } },
      }),
      prisma.schedule.findMany({
        where: { teacher_id: teacher.id, status: { not: 'cancelled' }, class: { status: { not: 'cancelled' } }, date: { gte: todayStart, lt: todayEnd } },
        include: { class: true, room: true, attendances: true },
        orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
      }),
      prisma.schedule.findMany({
        where: { teacher_id: teacher.id, status: { not: 'cancelled' }, class: { status: { not: 'cancelled' } }, date: { gte: todayStart, lt: weekEnd } },
        include: { class: true, room: true },
        orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
      }),
      prisma.attendance.findMany({
        where: { schedule: { teacher_id: teacher.id, ...attendanceStatsScheduleWhere(now) } },
        select: { status: true },
      }),
      dropoutRiskRepository.getSnapshots({ userId, role: 'teacher' }),
      prisma.class_materials.findMany({
        where: { OR: [
          { classes: { teacher_id: teacher.id } },
          { schedule: { teacher_id: teacher.id } },
          { schedule_id: null, classes: { schedules: { some: { teacher_id: teacher.id } } } },
        ] },
        select: { id: true, class_id: true, schedule_id: true, title: true, file_name: true, file_size: true, created_at: true,
          classes: { select: { name: true, teacher_id: true,
            schedules: { where: { teacher_id: teacher.id }, select: { id: true }, orderBy: { date: 'desc' }, take: 1 },
          } },
          schedule: { select: { id: true, date: true, start_time: true, end_time: true, status: true } },
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: 5,
      }),
    ]);

    const studentIds = new Set(classes.flatMap((item) => item.classEnrollments.map((enrollment) => enrollment.student_id)));
    const attendance = summarizeAttendance(attendances);
    const attention = attentionView(snapshots);

    return {
      role: 'teacher' as const,
      attendance,
      links: { dropoutAttention: '/ai/predictions?risk_level=attention' },
      kpis: {
        activeClasses: classes.length,
        students: studentIds.size,
        sessionsThisWeek: weekSchedules.length,
        attendanceRate: attendance.rate,
        supportCases: attention.supportCases,
      },
      charts: {},
      alerts: [],
      activities: [],
      lists: {
        todayClasses: todaySchedules.map((schedule) => this.mapSchedule(schedule)),
        upcomingSessions: weekSchedules.filter(schedule => schedule.start_time && scheduleMoment(schedule.date, schedule.start_time) > now)
          .map((schedule) => this.mapSchedule(schedule)),
        attentionStudents: attention.attentionStudents,
        materials: materials.map((item) => ({
          id: item.id,
          classId: item.class_id,
          className: item.classes.name,
          schedule: item.schedule,
          fileName: item.file_name,
          fileSize: item.file_size,
          action: item.schedule_id ? `/lms/sessions/${item.schedule_id}?material_scope=${item.schedule_id}`
            : item.classes.teacher_id === teacher.id ? `/lms/classes/${item.class_id}?tab=materials&material_scope=common`
              : `/lms/sessions/${item.classes.schedules[0]?.id}?material_scope=common`,
          title: item.title,
          date: item.created_at,
        })),
      },
    };
  }

  private async getStudentOverview(userId: number) {
    const now = new Date();
    const todayStart = startOfDay(now);
    const weekEnd = addDays(todayStart, 7);

    const student = await prisma.student.findUnique({ where: { user_id: userId } });
    if (!student) return emptyOverview('student');

    const [schedules, attendances, invoices, materials, enrollments] = await Promise.all([
      prisma.schedule.findMany({
        where: {
          date: { gte: todayStart, lt: weekEnd },
          status: { not: 'cancelled' },
          class: { status: { not: 'cancelled' }, classEnrollments: { some: { student_id: student.id, status: 'active' } } },
        },
        include: { class: true, room: true },
        orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
      }),
      prisma.attendance.findMany({
        where: { student_id: student.id, schedule: attendanceStatsScheduleWhere(now) },
        select: { status: true },
      }),
      prisma.invoice.findMany({
        where: { student_id: student.id },
        include: { payments: true, class: true },
        orderBy: [{ due_date: 'desc' }, { createdAt: 'desc' }],
        take: 5,
      }),
      prisma.class_materials.findMany({
        where: { classes: { classEnrollments: { some: { student_id: student.id, status: 'active' } } } },
        orderBy: { created_at: 'desc' },
        take: 5,
      }),
      prisma.classEnrollment.findMany({
        where: { student_id: student.id, status: { in: ['active', 'completed'] }, class: { status: { not: 'cancelled' } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { class_id: true, status: true, class: { select: { name: true, status: true,
          course: { select: { name: true, total_sessions: true } },
          schedules: { select: { date: true, end_time: true, status: true, memo: true,
            _count: { select: { attendances: true } },
            attendances: { where: { student_id: student.id }, select: { status: true } },
          } },
        } } },
      }),
    ]);

    const attendance = summarizeAttendance(attendances);
    const nextSchedule = schedules.find(schedule => schedule.start_time && scheduleMoment(schedule.date, schedule.start_time) > now);

    return {
      role: 'student' as const,
      attendance,
      kpis: {
        attendanceRate: attendance.rate,
        attendedSessions: attendance.present + attendance.late,
        absentSessions: attendance.absent,
      },
      charts: {},
      alerts: [],
      activities: [],
      lists: {
        nextClass: nextSchedule ? this.mapSchedule(nextSchedule) : null,
        weekSchedule: schedules.map((schedule) => this.mapSchedule(schedule)),
        classProgress: enrollments.map(enrollment => studentClassProgress(enrollment, now)),
        invoices: invoices.map((invoice) => {
          const balance = invoiceBalance(invoice, now);
          return {
            id: invoice.id,
            title: invoice.invoice_no,
            className: invoice.class?.name,
            dueDate: invoice.due_date,
            amount: balance.payable_amount,
            paidAmount: balance.paid_amount,
            remainingAmount: balance.remaining_amount,
            status: balance.collection_status,
          };
        }),
        materials: materials.map((item) => ({
          id: item.id,
          classId: item.class_id,
          title: item.title,
          date: item.created_at,
          type: 'material',
        })),
      },
    };
  }

  private async getRecentActivities(userId: number) {
    const activities = await prisma.leadActivity.findMany({
      where: { lead: { assigned_to: userId } },
      include: activityInclude,
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    return activities.map(mapActivity);
  }

  private mapSchedule(schedule: any) {
    return {
      id: schedule.id,
      classId: schedule.class_id,
      name: schedule.class?.name || 'Buổi học',
      date: schedule.date,
      startTime: schedule.start_time,
      endTime: schedule.end_time,
      room: schedule.room?.name,
      status: schedule.status,
      scheduleChange: sessionChangeInfo(schedule.memo, schedule.status, schedule.class?.status),
      students: schedule.attendances?.length,
    };
  }
}

export const dashboardService = new DashboardService();
