import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const m = vi.hoisted(() => ({ tenant: vi.fn(), upload: vi.fn(), update: vi.fn() }));
vi.mock('../src/database/admin-db', () => ({ adminPrisma: { tenant: { findUnique: m.tenant } } }));
vi.mock('../src/services/material.service', () => ({ materialService: { upload: m.upload, update: m.update } }));
vi.mock('../src/utils/jwt.util', () => ({ verifyToken: (token: string) => ({
  userId: 11, role: 'teacher', scope: 'tenant', tenantId: token === 'one' ? 7 : 8,
}) }));
vi.mock('../src/config/env', () => ({ env: { BASE_DOMAIN: 'localhost', NODE_ENV: 'test' } }));

// Keep the real tenant middleware, auth checks, AsyncLocalStorage and Multer.
import { currentTenantId, getTenantContext } from '../src/database/tenant-context';
import { invalidateTenantCache, resolveTenant } from '../src/middlewares/tenant.middleware';
import materialRoutes from '../src/routes/material.routes';

const app = express();
app.use(express.json(), resolveTenant, materialRoutes);
const file = Buffer.alloc(256 * 1024, 'pdf');
const upload = (subdomain: 'one' | 'two', token = subdomain) => request(app).post('/classes/3/materials')
  .set('Host', subdomain + '.localhost').set('Authorization', 'Bearer ' + token)
  .field('title', 'Practice').field('tenant_id', '999').field('schedule_id', '21')
  .attach('file', file, { filename: 'practice.pdf', contentType: 'application/pdf' });

beforeEach(() => {
  vi.clearAllMocks(); invalidateTenantCache();
  m.tenant.mockImplementation(async ({ where }) => ({ id: where.subdomain === 'one' ? 7 : 8,
    subdomain: where.subdomain, status: 'active', trial_ends_at: null }));
  m.upload.mockImplementation(async (data) => {
    const tenantId = currentTenantId();
    await new Promise(resolve => setImmediate(resolve));
    expect(currentTenantId()).toBe(tenantId);
    return { id: 1, tenant_id: tenantId, class_id: data.classId, schedule_id: data.scheduleId, file_size: data.file.size };
  });
  m.update.mockImplementation(async (_id, _userId, _role, data) => {
    const tenantId = currentTenantId();
    await new Promise(resolve => setImmediate(resolve));
    expect(currentTenantId()).toBe(tenantId);
    return { id: 1, tenant_id: tenantId, replaced: !!data.file };
  });
});

describe('Real multipart requests preserve tenant context', () => {
  it('keeps the authenticated tenant after parsing a streamed upload', async () => {
    const res = await upload('one');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ tenant_id: 7, class_id: 3, schedule_id: 21, file_size: file.length });
    expect(getTenantContext()).toBeUndefined();
  });
  it('keeps replacement uploads and multipart metadata edits in the same tenant', async () => {
    const replace = await request(app).put('/materials/1').set('Host', 'one.localhost').set('Authorization', 'Bearer one')
      .field('title', 'Replacement').attach('file', file, { filename: 'practice.pdf', contentType: 'application/pdf' });
    expect(replace.status).toBe(200);
    expect(replace.body.data).toMatchObject({ tenant_id: 7, replaced: true });
    const edit = await request(app).put('/materials/1').set('Host', 'two.localhost').set('Authorization', 'Bearer two')
      .field('title', 'New title').field('schedule_id', '');
    expect(edit.status).toBe(200);
    expect(edit.body.data).toMatchObject({ tenant_id: 8, replaced: false });
  });
  it('isolates concurrent uploads from different tenants', async () => {
    const [one, two] = await Promise.all([upload('one'), upload('two')]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect([one.body.data.tenant_id, two.body.data.tenant_id]).toEqual([7, 8]);
    expect(getTenantContext()).toBeUndefined();
  });
  it('retains auth and upload validation before reaching the service', async () => {
    const wrongTenant = await request(app).post('/classes/3/materials').set('Host', 'one.localhost')
      .set('Authorization', 'Bearer two').send({ title: 'Practice', tenant_id: 7 });
    expect(wrongTenant.status).toBe(403);
    const wrongField = await request(app).post('/classes/3/materials').set('Host', 'one.localhost').set('Authorization', 'Bearer one')
      .field('title', 'Practice').attach('unexpected', Buffer.from('pdf'), { filename: 'practice.pdf', contentType: 'application/pdf' });
    expect(wrongField.status).toBe(400);
    expect(wrongField.body.success).toBe(false);
    expect(m.upload).not.toHaveBeenCalled();
  });
});
