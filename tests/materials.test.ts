import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const m = vi.hoisted(() => ({
  cls: vi.fn(), session: vi.fn(), list: vi.fn(), find: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
  upload: vi.fn(), cleanup: vi.fn(), sign: vi.fn(), role: 'admin',
}));
vi.mock('../src/database/db', () => ({ prisma: {
  class: { findFirst: m.cls }, schedule: { findFirst: m.session },
  class_materials: { findMany: m.list, findFirst: m.find, create: m.create, update: m.update, delete: m.remove },
} }));
vi.mock('../src/config/supabase', () => ({ SUPABASE_STORAGE_BUCKET: 'class-materials',
  getSupabase: () => ({ storage: { from: () => ({ upload: m.upload, remove: m.cleanup, createSignedUrl: m.sign }) } }),
}));
vi.mock('../src/database/tenant-context', () => ({ currentTenantId: () => 7 }));
vi.mock('../src/middlewares/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => { req.user = { userId: 11, role: m.role }; next(); },
  authorize: (...roles: string[]) => (_req: any, res: any, next: any) => roles.includes(m.role) ? next() : res.sendStatus(403),
}));
import { materialService as service } from '../src/services/material.service';
import materialRoutes from '../src/routes/material.routes';

const app = express();
app.use(express.json(), materialRoutes);
const session = (id: number, userId: number) => ({ id, date: new Date('2026-11-22'),
  start_time: new Date('1970-01-01T08:00:00Z'), end_time: new Date('1970-01-01T10:00:00Z'), status: 'completed', teacher: { user_id: userId } });
const item = (scope: number | null = null) => ({ id: 1, tenant_id: 7, class_id: 3, schedule_id: scope,
  title: 'Review', file_name: 'review.pdf', file_url: 'tenant-7/class-3/old.pdf', file_type: 'application/pdf',
  file_size: 8, uploaded_by: 11, updated_at: new Date('2026-11-21'), created_at: new Date('2026-11-21') });
const file = { originalname: 'review.pdf', mimetype: 'application/pdf', size: 8, buffer: Buffer.from('test-pdf') };
const upload = (extra: object = {}) => service.upload({ classId: 3, userId: 11, role: 'teacher', title: ' Review ', file, ...extra });

beforeEach(() => {
  vi.resetAllMocks(); m.role = 'admin';
  m.cls.mockResolvedValue({ teacher: { user_id: 11 }, schedules: [session(21, 11), session(22, 12)], classEnrollments: [{ id: 5 }] });
  m.session.mockResolvedValue({ class_id: 3 });
  m.find.mockResolvedValue(item()); m.list.mockResolvedValue([item(), item(21), item(22)]);
  m.upload.mockResolvedValue({ error: null }); m.cleanup.mockResolvedValue({ error: null });
  m.create.mockImplementation(({ data }) => ({ ...item(), ...data }));
  m.update.mockImplementation(({ data }) => ({ ...item(), ...data }));
  m.remove.mockResolvedValue(item());
  m.sign.mockResolvedValue({ data: { signedUrl: 'https://storage.example.test/download' }, error: null });
});

describe('Materials share metadata while enforcing class/session permissions', () => {
  it('returns existing common materials without generating storage URLs', async () => {
    const result = await service.getByClass(3, 11, 'teacher');
    expect(result.can_upload_common).toBe(true);
    expect(result.can_upload_schedule_ids).toEqual([21, 22]);
    expect(result.data[0]).toMatchObject({ schedule_id: null, can_manage: true });
    expect(result.data[0]).not.toHaveProperty('file_url');
    expect(m.list.mock.calls[0][0].where).toEqual({ tenant_id: 7, class_id: 3 });
    expect(m.sign).not.toHaveBeenCalled();
  });
  it('limits a substitute teacher to common documents and their own sessions', async () => {
    const result = await service.getByClass(3, 12, 'teacher');
    expect(result.can_upload_common).toBe(false);
    expect(result.can_upload_schedule_ids).toEqual([22]);
    expect(result.schedules.map(s => s.id)).toEqual([22]);
    expect(m.list.mock.calls[0][0].where.OR).toEqual([{ schedule_id: null }, { schedule_id: { in: [22] } }]);
    expect(result.data.map(i => i.can_manage)).toEqual([false, false, true]);
    await expect(service.getBySession(21, 12, 'teacher')).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.update(1, 12, 'teacher', { title: 'Edit common' })).rejects.toMatchObject({ statusCode: 403 });
    m.find.mockResolvedValue(item(21));
    await expect(service.download(1, 12, 'teacher')).rejects.toMatchObject({ statusCode: 403 });
    expect(m.sign).not.toHaveBeenCalled();
  });
  it('allows the assigned session teacher to upload after the session ends', async () => {
    const result = await upload({ userId: 12, scheduleId: 22 });
    expect(result).toMatchObject({ schedule_id: 22, can_manage: true, title: 'Review' });
    expect(m.create.mock.calls[0][0].data).toMatchObject({ tenant_id: 7, class_id: 3, schedule_id: 22, uploaded_by: 12 });
    await expect(upload({ userId: 12, scheduleId: null })).rejects.toMatchObject({ statusCode: 403 });
    await expect(upload({ userId: 12, scheduleId: 21 })).rejects.toMatchObject({ statusCode: 403 });
    await expect(upload({ scheduleId: 999 })).rejects.toMatchObject({ statusCode: 400 });
    expect(m.upload).toHaveBeenCalledTimes(1);
  });
  it('uses active/completed enrollments; students can read but cannot manage files', async () => {
    const result = await service.getBySession(21, 50, 'student');
    expect(result.can_upload_common).toBe(false);
    expect(result.can_upload_schedule_ids).toEqual([]);
    expect(result.data.every(i => !i.can_manage)).toBe(true);
    expect(m.cls.mock.calls[0][0].select.classEnrollments.where).toEqual({ status: { in: ['active', 'completed'] }, student: { user_id: 50 } });
    expect(m.list.mock.calls[0][0].where.OR).toEqual([{ schedule_id: null }, { schedule_id: 21 }]);
    await expect(service.remove(1, 50, 'student')).rejects.toMatchObject({ statusCode: 403 });
    m.cls.mockResolvedValue({ teacher: null, schedules: [], classEnrollments: [] });
    await expect(service.download(1, 50, 'student')).rejects.toMatchObject({ statusCode: 403 });
  });
  it('rejects missing classes, unrelated teachers, sales and other tenants before storage calls', async () => {
    await expect(service.getByClass(3, 11, 'sale')).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.getByClass(3, 99, 'teacher')).rejects.toMatchObject({ statusCode: 403 });
    m.cls.mockResolvedValue(null);
    await expect(upload()).rejects.toMatchObject({ statusCode: 404 });
    m.find.mockResolvedValue(null);
    await expect(service.download(1, 11, 'admin')).rejects.toMatchObject({ statusCode: 404 });
    expect(m.find.mock.calls.at(-1)[0].where).toEqual({ id: 1, tenant_id: 7 });
    expect(m.upload).not.toHaveBeenCalled(); expect(m.sign).not.toHaveBeenCalled();
  });
});

describe('Storage consistency and downloads', () => {
  it.each([
    [{ statusCode: '404', message: 'Bucket not found' }, 503, 'chưa được thiết lập'],
    [{ statusCode: '403', message: 'Unauthorized' }, 503, 'quyền truy cập'],
    [{ statusCode: '413', message: 'Payload too large' }, 400, 'dung lượng'],
    [{ code: 'InvalidMimeType', message: 'Mime type not supported' }, 400, 'Định dạng'],
    [{ message: 'fetch failed', originalError: { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } } }, 503, 'chứng chỉ HTTPS'],
  ])('reports storage failures without saving metadata', async (error, statusCode, text) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      m.upload.mockResolvedValue({ error });
      await expect(upload()).rejects.toMatchObject({ statusCode, message: expect.stringContaining(text) });
      expect(m.create).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('[Material] Storage request failed:', expect.objectContaining({ action: 'upload' }));
    } finally { log.mockRestore(); }
  });
  it('preserves Vietnamese browser filenames and accepts the Windows ZIP MIME', async () => {
    const name = 'Bài tập buổi 1.pdf';
    const encoded = Buffer.from(name, 'utf8').toString('latin1');
    const result = await upload({ file: { ...file, originalname: encoded } });
    expect(result.file_name).toBe(name);
    const native = await upload({ file: { ...file, originalname: name } });
    expect(native.file_name).toBe(name);
    const zip = await upload({ file: { ...file, originalname: 'practice.zip', mimetype: 'application/x-zip-compressed' } });
    expect(zip.file_name).toBe('practice.zip');
  });
  it('checks file content, type, size and title before uploading', async () => {
    for (const extra of [{ title: ' ' }, { title: 'x'.repeat(201) }, { file: { ...file, buffer: Buffer.alloc(0) } },
      { file: { ...file, size: 21 * 1024 * 1024 } }, { file: { ...file, originalname: 'bad.exe' } }]) {
      await expect(upload(extra)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(m.upload).not.toHaveBeenCalled();
  });
  it('removes a new file if metadata cannot be saved', async () => {
    m.create.mockRejectedValue(new Error('DB failure'));
    await expect(upload()).rejects.toThrow('DB failure');
    const path = m.upload.mock.calls[0][0];
    expect(path).toMatch(/^tenant-7\/class-3\/[a-f0-9-]+\.pdf$/);
    expect(m.cleanup).toHaveBeenCalledWith([path]);
  });
  it('keeps the original file if replacement fails and cleans up only the new file on conflict', async () => {
    m.update.mockRejectedValue({ code: 'P2025' });
    await expect(service.update(1, 11, 'teacher', { file })).rejects.toMatchObject({ statusCode: 409 });
    expect(m.cleanup).toHaveBeenCalledWith([m.upload.mock.calls[0][0]]);
    expect(m.cleanup).not.toHaveBeenCalledWith([item().file_url]);
    m.upload.mockResolvedValue({ error: { message: 'storage down' } });
    await expect(service.update(1, 11, 'teacher', { file })).rejects.toMatchObject({ statusCode: 502 });
    expect(m.update).toHaveBeenCalledTimes(1);
  });
  it('updates metadata without reuploading and replaces a file only after its DB record is saved', async () => {
    m.find.mockResolvedValue(item(21));
    await service.update(1, 11, 'teacher', { title: ' Common ', scheduleId: null });
    expect(m.update.mock.calls[0][0]).toMatchObject({ where: { id: 1, tenant_id: 7, file_url: item().file_url }, data: { title: 'Common', schedule_id: null } });
    expect(m.upload).not.toHaveBeenCalled();
    await service.update(1, 11, 'teacher', { file });
    expect(m.update.mock.calls[1][0].data.schedule_id).toBe(21);
    expect(m.cleanup).toHaveBeenCalledWith([item().file_url]);
    expect(m.cleanup.mock.invocationCallOrder[0]).toBeGreaterThan(m.update.mock.invocationCallOrder[1]);
  });
  it('does not remove storage content if DB deletion conflicts', async () => {
    m.remove.mockRejectedValue({ code: 'P2025' });
    await expect(service.remove(1, 11, 'teacher')).rejects.toMatchObject({ statusCode: 409 });
    expect(m.cleanup).not.toHaveBeenCalled();
    m.remove.mockResolvedValue(item());
    await service.remove(1, 11, 'teacher');
    expect(m.cleanup).toHaveBeenCalledWith([item().file_url]);
  });
  it('creates a fresh signed URL for each download with the original filename', async () => {
    await service.download(1, 11, 'student'); await service.download(1, 11, 'student');
    expect(m.sign).toHaveBeenCalledTimes(2);
    expect(m.sign).toHaveBeenCalledWith(item().file_url, 300, { download: 'review.pdf' });
    m.sign.mockResolvedValue({ error: { statusCode: '404' } });
    await expect(service.download(1, 11, 'student')).rejects.toMatchObject({ statusCode: 404 });
  });
  it('supports old public URLs only from the configured Supabase project', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://project.example.test');
    m.find.mockResolvedValue({ ...item(), file_url: 'https://project.example.test/storage/v1/object/public/class-materials/old%20file.pdf' });
    await service.download(1, 11, 'student');
    expect(m.sign).toHaveBeenCalledWith('old file.pdf', 300, { download: 'review.pdf' });
    m.find.mockResolvedValue({ ...item(), file_url: 'https://foreign.example.test/storage/v1/object/public/class-materials/file.pdf' });
    await expect(service.download(1, 11, 'student')).rejects.toMatchObject({ statusCode: 404 });
    expect(m.sign).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });
});

describe('Material HTTP contract', () => {
  it('validates identifiers, restricts sales and returns uncached downloads', async () => {
    for (const id of ['0', '-1', '1x', '2147483648']) expect((await request(app).get('/materials/' + id + '/download')).status).toBe(400);
    const res = await request(app).get('/materials/1/download');
    expect(res.status).toBe(200); expect(res.headers['cache-control']).toBe('no-store'); expect(res.body.data.expires_in).toBe(300);
    m.role = 'sale';
    expect((await request(app).get('/classes/3/materials')).status).toBe(403);
  });
  it('accepts multipart upload with optional session scope and metadata-only edits', async () => {
    const res = await request(app).post('/classes/3/materials').field('title', 'Review').field('schedule_id', '21')
      .attach('file', file.buffer, { filename: 'review.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(200); expect(res.body.data.schedule_id).toBe(21);
    const edit = await request(app).put('/materials/1').field('title', 'Common').field('schedule_id', '');
    expect(edit.status).toBe(200); expect(edit.body.data.schedule_id).toBeNull();
    expect(m.upload).toHaveBeenCalledTimes(1);
    const bad = await request(app).post('/classes/3/materials').field('title', 'Review').field('schedule_id', 'bad')
      .attach('file', file.buffer, { filename: 'review.pdf', contentType: 'application/pdf' });
    expect(bad.status).toBe(400); expect(m.upload).toHaveBeenCalledTimes(1);
  });
});
