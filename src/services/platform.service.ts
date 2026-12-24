import { Prisma } from '../generated/prisma';
import { adminPrisma } from '../database/admin-db';
import { ApiError } from '../utils/apiError';
import { invalidateTenantCache } from '../middlewares/tenant.middleware';

const DAY_MS = 86_400_000;
const EXPIRING_WINDOW_DAYS = 7;
/** Đủ cho biểu đồ 12 tháng và 12 tháng liền trước để so sánh. */
const HISTORY_MONTHS = 24;

export const addMonths = (date: Date, months: number): Date => {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
};

interface StatsRow {
  by_status: Record<string, number>;
  new_this_week: number;
  trial_expired: number;
  mrr: number;
  this_month: number;
  subscriptions: { id: number; name: string; subdomain: string; plan_id: number; period_end: string }[];
  trials: { id: number; name: string; subdomain: string; trial_ends_at: string }[];
  by_plan: { plan_id: number | null; code: string | null; name: string | null; count: number }[];
  total_users: number;
  history: { month: string; revenue: number; revenue_to_date: number; new_tenants: number }[];
}

interface UsageRow {
  users: number;
  students: number;
  teachers: number;
  leads: number;
  classes: number;
  subscription: {
    id: number; tenant_id: number; plan_id: number; status: string; amount: number;
    period_start: string; period_end: string; createdAt: string; updatedAt: string;
  } | null;
}

const requireTenant = async (id: number) => {
  const tenant = await adminPrisma.tenant.findUnique({ where: { id } });
  if (!tenant) throw new ApiError(404, 'Không tìm thấy trung tâm');
  return tenant;
};

export const platformService = {
  /**
   * Số liệu tổng quan cho dashboard Super Admin.
   * Gom vào một câu SQL: database ở xa, mỗi lượt truy vấn tốn vài trăm ms nên 10 truy vấn riêng làm trang chậm hẳn.
   */
  async stats() {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
    const soon = new Date(now.getTime() + EXPIRING_WINDOW_DAYS * DAY_MS);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    // Mốc đầu của từng tháng, thêm đầu tháng sau làm mốc kết thúc cho tháng hiện tại
    const monthStarts = Array.from(
      { length: HISTORY_MONTHS + 1 },
      (_, i) => new Date(now.getFullYear(), now.getMonth() - HISTORY_MONTHS + 1 + i, 1)
    );
    const elapsedSeconds = (now.getTime() - monthStart.getTime()) / 1000;

    const [{ data }] = await adminPrisma.$queryRaw<{ data: StatsRow }[]>`
      SELECT json_build_object(
        'by_status', (
          SELECT COALESCE(json_object_agg(status, n), '{}'::json)
          FROM (SELECT status, COUNT(*)::int AS n FROM tenants GROUP BY status) g
        ),
        'new_this_week', (SELECT COUNT(*)::int FROM tenants WHERE "createdAt" >= ${weekAgo}),
        'trial_expired', (SELECT COUNT(*)::int FROM tenants WHERE status = 'trial' AND trial_ends_at <= ${now}),
        -- MRR: quy đổi mỗi kỳ trả phí về theo tháng (30 ngày, tối thiểu 1 tháng)
        'mrr', (
          SELECT COALESCE(ROUND(SUM(
            amount / GREATEST(1, ROUND(EXTRACT(EPOCH FROM period_end - period_start)::numeric / 2592000))
          )), 0)::float8
          FROM tenant_subscriptions
          WHERE status = 'active' AND amount > 0 AND period_start <= ${now} AND period_end > ${now}
        ),
        'this_month', (
          SELECT COALESCE(SUM(amount), 0)::float8
          FROM tenant_subscriptions
          WHERE amount > 0 AND period_start >= ${monthStart}
        ),
        'subscriptions', (
          SELECT COALESCE(json_agg(x ORDER BY x.period_end), '[]'::json)
          FROM (
            SELECT t.id, t.name, t.subdomain, s.plan_id, s.period_end
            FROM tenant_subscriptions s JOIN tenants t ON t.id = s.tenant_id
            WHERE s.status = 'active' AND s.amount > 0 AND s.period_end > ${now} AND s.period_end <= ${soon}
            ORDER BY s.period_end LIMIT 10
          ) x
        ),
        'trials', (
          SELECT COALESCE(json_agg(x ORDER BY x.trial_ends_at), '[]'::json)
          FROM (
            SELECT id, name, subdomain, trial_ends_at FROM tenants
            WHERE status = 'trial' AND trial_ends_at > ${now} AND trial_ends_at <= ${soon}
            ORDER BY trial_ends_at LIMIT 10
          ) x
        ),
        'by_plan', (
          SELECT COALESCE(json_agg(x), '[]'::json)
          FROM (
            SELECT t.plan_id, p.code, p.name, COUNT(*)::int AS count
            FROM tenants t LEFT JOIN subscription_plans p ON p.id = t.plan_id
            GROUP BY t.plan_id, p.code, p.name
          ) x
        ),
        'total_users', (SELECT COUNT(*)::int FROM users),
        -- revenue_to_date: tính đến cùng thời điểm trong tháng, để so tháng đang chạy với kỳ trước cho công bằng
        'history', (
          SELECT json_agg(json_build_object(
            'month', m.start_at,
            'revenue', (
              SELECT COALESCE(SUM(amount), 0)::float8 FROM tenant_subscriptions
              WHERE amount > 0 AND period_start >= m.start_at AND period_start < m.end_at
            ),
            'revenue_to_date', (
              SELECT COALESCE(SUM(amount), 0)::float8 FROM tenant_subscriptions
              WHERE amount > 0 AND period_start >= m.start_at
                AND period_start < LEAST(m.end_at, m.start_at + make_interval(secs => ${elapsedSeconds}::float8))
            ),
            'new_tenants', (
              SELECT COUNT(*)::int FROM tenants WHERE "createdAt" >= m.start_at AND "createdAt" < m.end_at
            )
          ) ORDER BY m.start_at)
          FROM (
            SELECT start_at, LEAD(start_at) OVER (ORDER BY start_at) AS end_at
            FROM unnest(${monthStarts}::timestamptz[]) AS start_at
          ) m
          WHERE m.end_at IS NOT NULL
        )
      ) AS data`;

    return {
      tenants: {
        total: Object.values(data.by_status).reduce((n, c) => n + c, 0),
        byStatus: data.by_status,
        newThisWeek: data.new_this_week,
        trialExpired: data.trial_expired,
      },
      revenue: { mrr: data.mrr, thisMonth: data.this_month },
      expiringSoon: {
        windowDays: EXPIRING_WINDOW_DAYS,
        subscriptions: data.subscriptions.map((s) => ({
          tenant: { id: s.id, name: s.name, subdomain: s.subdomain },
          plan_id: s.plan_id,
          period_end: new Date(s.period_end),
        })),
        trials: data.trials.map((t) => ({ ...t, trial_ends_at: new Date(t.trial_ends_at) })),
      },
      planDistribution: data.by_plan.map((r) => ({
        plan_id: r.plan_id,
        code: r.code,
        name: r.plan_id ? r.name : 'Chưa có gói',
        count: r.count,
      })),
      totalUsers: data.total_users,
      history: data.history.map((h) => ({
        month: new Date(h.month),
        revenue: h.revenue,
        revenueToDate: h.revenue_to_date,
        newTenants: h.new_tenants,
      })),
    };
  },

  /** Chi tiết một trung tâm kèm mức sử dụng so với giới hạn của gói. */
  async tenantDetail(id: number) {
    // Hai truy vấn song song (vừa đủ pool) thay vì lần lượt 7 truy vấn.
    const [tenant, counts] = await Promise.all([
      adminPrisma.tenant.findUnique({ where: { id }, include: { plan: true } }),
      adminPrisma.$queryRaw<UsageRow[]>`
        SELECT
          (SELECT COUNT(*)::int FROM users WHERE tenant_id = ${id}) AS users,
          (SELECT COUNT(*)::int FROM students WHERE tenant_id = ${id}) AS students,
          (SELECT COUNT(*)::int FROM teachers WHERE tenant_id = ${id}) AS teachers,
          (SELECT COUNT(*)::int FROM leads WHERE tenant_id = ${id}) AS leads,
          (SELECT COUNT(*)::int FROM classes WHERE tenant_id = ${id}) AS classes,
          (
            SELECT to_json(s) FROM tenant_subscriptions s
            WHERE s.tenant_id = ${id} AND s.status = 'active' AND s.period_end > ${new Date()}
            ORDER BY s.period_end DESC LIMIT 1
          ) AS subscription`,
    ]);
    if (!tenant) throw new ApiError(404, 'Không tìm thấy trung tâm');

    const { subscription: sub, ...usage } = counts[0];

    return {
      tenant,
      usage: {
        ...usage,
        limits: { max_users: tenant.plan?.max_users ?? null, max_students: tenant.plan?.max_students ?? null },
      },
      // Giữ đúng kiểu như Prisma trả về: tiền là chuỗi, thời gian là ISO
      currentSubscription: sub && {
        ...sub,
        amount: new Prisma.Decimal(sub.amount),
        period_start: new Date(sub.period_start),
        period_end: new Date(sub.period_end),
        createdAt: new Date(sub.createdAt),
        updatedAt: new Date(sub.updatedAt),
      },
    };
  },

  async updateTenant(id: number, data: { name?: string; contact_email?: string | null; contact_phone?: string | null }) {
    await requireTenant(id);
    return adminPrisma.tenant.update({ where: { id }, data });
  },

  async setStatus(id: number, status: 'trial' | 'active' | 'suspended' | 'closed') {
    const tenant = await requireTenant(id);
    if (tenant.status === 'closed' && status !== 'closed') {
      throw new ApiError(409, 'Trung tâm đã đóng, không thể mở lại');
    }
    const updated = await adminPrisma.tenant.update({ where: { id }, data: { status } });
    invalidateTenantCache(updated.subdomain);
    return { before: tenant.status, tenant: updated };
  },

  async listSubscriptions(id: number) {
    await requireTenant(id);
    return adminPrisma.tenantSubscription.findMany({
      where: { tenant_id: id },
      orderBy: { period_start: 'desc' },
      include: { plan: { select: { id: true, code: true, name: true } } },
    });
  },

  /** Đổi/nâng gói: hủy kỳ đang chạy, mở kỳ mới theo số tháng, cập nhật gói của trung tâm. */
  async changePlan(id: number, planId: number, months: number) {
    const tenant = await requireTenant(id);
    if (tenant.status === 'closed') throw new ApiError(409, 'Trung tâm đã đóng');

    const plan = await adminPrisma.subscriptionPlan.findFirst({ where: { id: planId, is_active: true } });
    if (!plan) throw new ApiError(400, 'Gói dịch vụ không tồn tại hoặc đã ngừng bán');

    const now = new Date();
    const amount = new Prisma.Decimal(plan.price_monthly).mul(months);

    const result = await adminPrisma.$transaction(async (tx) => {
      await tx.tenantSubscription.updateMany({
        where: { tenant_id: id, status: 'active' },
        data: { status: 'cancelled' },
      });
      const subscription = await tx.tenantSubscription.create({
        data: {
          tenant_id: id,
          plan_id: plan.id,
          status: 'active',
          amount,
          period_start: now,
          period_end: addMonths(now, months),
        },
      });
      const updated = await tx.tenant.update({
        where: { id },
        data: {
          plan_id: plan.id,
          // Trung tâm dùng thử chuyển sang chính thức khi có kỳ đăng ký
          ...(tenant.status === 'trial' ? { status: 'active', trial_ends_at: null } : {}),
        },
      });
      return { tenant: updated, subscription };
    });

    invalidateTenantCache(tenant.subdomain);
    return { ...result, previous_plan_id: tenant.plan_id };
  },

  /** Gia hạn thêm số ngày cho kỳ đang chạy (và thời hạn dùng thử nếu đang trial). */
  async extend(id: number, days: number) {
    const tenant = await requireTenant(id);
    if (tenant.status === 'closed') throw new ApiError(409, 'Trung tâm đã đóng');

    const now = new Date();
    const result = await adminPrisma.$transaction(async (tx) => {
      const current = await tx.tenantSubscription.findFirst({
        where: { tenant_id: id, status: 'active' },
        orderBy: { period_end: 'desc' },
      });
      if (!current && tenant.status !== 'trial') {
        throw new ApiError(409, 'Trung tâm chưa có kỳ đăng ký để gia hạn');
      }

      const extendFrom = (d: Date) => new Date(Math.max(d.getTime(), now.getTime()) + days * DAY_MS);
      const subscription = current
        ? await tx.tenantSubscription.update({
            where: { id: current.id },
            data: { period_end: extendFrom(current.period_end) },
          })
        : null;
      const updated =
        tenant.status === 'trial'
          ? await tx.tenant.update({
              where: { id },
              data: { trial_ends_at: extendFrom(tenant.trial_ends_at ?? now) },
            })
          : tenant;
      return { tenant: updated, subscription };
    });

    invalidateTenantCache(tenant.subdomain);
    return result;
  },
};
