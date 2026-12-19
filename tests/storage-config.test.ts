import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ storage: {} }) }));
const jwt = (role: string) => 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.test';
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('SUPABASE_URL', 'https://project.example.test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Storage requires backend credentials', () => {
  it.each(['sb_publishable_test', jwt('anon')])('rejects a public/client key', async (key) => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', key);
    const { getSupabase } = await import('../src/config/supabase');
    expect(getSupabase).toThrow(expect.objectContaining({ statusCode: 503 }));
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(key);
  });
  it.each(['sb_secret_test', jwt('service_role')])('accepts supported server key formats', async (key) => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', key);
    const { getSupabase } = await import('../src/config/supabase');
    expect(getSupabase()).toHaveProperty('storage');
    expect(console.error).not.toHaveBeenCalled();
  });
});
