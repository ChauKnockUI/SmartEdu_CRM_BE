import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ teacher: vi.fn(), classes: vi.fn(), schedules: vi.fn(), attendance: vi.fn(), materials: vi.fn() }));
vi.mock('../src/database/db', () => ({ prisma: {
  teacher: { findUnique: m.teacher }, class: { findMany: m.classes }, schedule: { findMany: m.schedules },
  attendance: { findMany: m.attendance }, class_materials: { findMany: m.materials },
}, withTenantTx: vi.fn() }));
vi.mock('../src/services/invoice.service', () => ({ invoiceService: {} }));
vi.mock('../src/repositories/dropoutRisk.repository', () => ({ dropoutRiskRepository: { getSnapshots: async () => [] }, dropoutAttention: () => [] }));
import { dashboardService } from '../src/services/dashboard.service';

beforeEach(() => {
  vi.resetAllMocks();
  m.teacher.mockResolvedValue({ id: 2 });
  m.classes.mockResolvedValue([]); m.schedules.mockResolvedValue([]); m.attendance.mockResolvedValue([]);
  m.materials.mockResolvedValue([]);
});

describe('Teacher dashboard material access and destinations', () => {
  it('includes class ownership, own sessions and common files for substitute teachers only', async () => {
    await dashboardService.getOverview(11, 'teacher');
    const query = m.materials.mock.calls[0][0];
    expect(query.where.OR).toEqual([
      { classes: { teacher_id: 2 } }, { schedule: { teacher_id: 2 } },
      { schedule_id: null, classes: { schedules: { some: { teacher_id: 2 } } } },
    ]);
    expect(query.select).not.toHaveProperty('file_url');
    expect(query.select.classes.select.schedules.where).toEqual({ teacher_id: 2 });
    expect(query.take).toBe(5);
  });
  it('opens files in the correct session or class without linking substitutes to forbidden class pages', async () => {
    const common = { id: 5, class_id: 3, schedule_id: null, title: 'Review', file_name: 'review.pdf', file_size: 2048,
      created_at: new Date('2026-11-23'), schedule: null, classes: { name: 'Class A', teacher_id: 2, schedules: [] } };
    m.materials.mockResolvedValue([
      common,
      { ...common, id: 6, schedule_id: 21, schedule: { id: 21 } },
      { ...common, id: 7, classes: { ...common.classes, teacher_id: 99, schedules: [{ id: 22 }] } },
    ]);
    const data = await dashboardService.getOverview(11, 'teacher');
    const materials = (data.lists as any).materials;
    expect(materials.map((item: any) => item.action)).toEqual([
      '/lms/classes/3?tab=materials&material_scope=common',
      '/lms/sessions/21?material_scope=21',
      '/lms/sessions/22?material_scope=common',
    ]);
    expect(materials[0]).toMatchObject({ className: 'Class A', fileName: 'review.pdf', fileSize: 2048 });
    expect(materials[0]).not.toHaveProperty('file_url');
  });
});
