import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { buildServer } from '../src/server.ts';
import { validateScreeningResult } from '../src/validate.ts';
import { resetDataCache } from '../src/data/runtime.ts';

// No live network in unit tests: force the data layer onto its last-good
// store fallback (data/constants.json) so /screen is fast and deterministic.
beforeAll(() => {
  resetDataCache();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests'); }));
});
afterAll(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllEnvs());

const valid = {
  householdSize: 2,
  monthlyGrossIncome: 2800,
  earnedIncome: 2800,
  hasChildren: true,
  hasElderlyOrDisabled: false,
  isRenter: true,
  monthlyRent: 1800,
  countyFips: '06075',
  preferredLanguage: 'en',
};

describe('POST /screen — the real engine endpoint (adversarial gate 0 checks)', () => {
  it('allows the Expo dev server to preflight POST requests', async () => {
    const res = await buildServer().inject({
      method: 'OPTIONS',
      url: '/screen',
      headers: { origin: 'http://localhost:8081', 'access-control-request-method': 'POST' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:8081');
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    expect(res.headers.vary).toBe('Origin');
  });

  it('does not grant CORS access to an unlisted origin', async () => {
    const res = await buildServer().inject({
      method: 'OPTIONS',
      url: '/screen',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers.vary).toBe('Origin');
  });

  it('honours additional comma-separated CORS_ORIGINS', async () => {
    vi.stubEnv('CORS_ORIGINS', 'https://app.example, https://partner.example');
    const res = await buildServer().inject({
      method: 'OPTIONS',
      url: '/screen',
      headers: { origin: 'https://partner.example', 'access-control-request-method': 'POST' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://partner.example');
  });

  it('valid body → 200 with a contract-valid, non-placeholder ScreeningResult[]', async () => {
    const res = await buildServer().inject({ method: 'POST', url: '/screen', payload: valid });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    const v = validateScreeningResult(body[0]);
    expect(v.errors).toEqual([]);
    expect(JSON.stringify(body)).not.toMatch(/MOCK/i);
  });

  it('malformed body (missing householdSize) → 400, not a crash', async () => {
    const { householdSize, ...rest } = valid;
    const res = await buildServer().inject({ method: 'POST', url: '/screen', payload: rest });
    expect(res.statusCode).toBe(400);
  });

  it('householdSize 0 and -1 → 400, not silently accepted', async () => {
    for (const bad of [0, -1]) {
      const res = await buildServer().inject({ method: 'POST', url: '/screen', payload: { ...valid, householdSize: bad } });
      expect(res.statusCode).toBe(400);
    }
  });

  it('garbage body → 400', async () => {
    const res = await buildServer().inject({
      method: 'POST',
      url: '/screen',
      payload: 'not json at all',
      headers: { 'content-type': 'text/plain' },
    });
    expect([400, 415]).toContain(res.statusCode);
  });

  it('missing monthlyGrossIncome → 400 (engine-required field)', async () => {
    const { monthlyGrossIncome, ...rest } = valid;
    const res = await buildServer().inject({ method: 'POST', url: '/screen', payload: rest });
    expect(res.statusCode).toBe(400);
  });
});

describe('per-client rate limits', () => {
  it('/sync allows exactly 3 requests and rejects a 4th despite spoofed X-Forwarded-For', async () => {
    const app = buildServer();
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/sync',
        headers: { 'do-connecting-ip': '203.0.113.10', 'x-forwarded-for': `198.51.100.${i + 1}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const over = await app.inject({
      method: 'POST',
      url: '/sync',
      headers: { 'do-connecting-ip': '203.0.113.10', 'x-forwarded-for': '192.0.2.99' },
    });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe('rate_limited');
  });

  it('/adversarial-test allows exactly 5 requests and rejects a 6th despite spoofed X-Forwarded-For', async () => {
    vi.stubEnv('AGENT_INTAKE_URL', '');
    vi.stubEnv('AGENT_INTAKE_KEY', '');
    vi.stubEnv('AGENT_FOOD_URL', '');
    vi.stubEnv('AGENT_FOOD_KEY', '');
    const app = buildServer();
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/adversarial-test',
        payload: {},
        headers: { 'do-connecting-ip': '203.0.113.20', 'x-forwarded-for': `198.51.100.${i + 1}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const over = await app.inject({
      method: 'POST',
      url: '/adversarial-test',
      payload: {},
      headers: { 'do-connecting-ip': '203.0.113.20', 'x-forwarded-for': '192.0.2.99' },
    });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe('rate_limited');
  });

  it('uses do-connecting-ip to separate client buckets', async () => {
    const app = buildServer();
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/sync',
        headers: { 'do-connecting-ip': '203.0.113.30', 'x-forwarded-for': '198.51.100.10' },
      });
      expect(res.statusCode).toBe(200);
    }
    const otherClient = await app.inject({
      method: 'POST',
      url: '/sync',
      headers: { 'do-connecting-ip': '203.0.113.31', 'x-forwarded-for': '198.51.100.10' },
    });
    expect(otherClient.statusCode).toBe(200);
  });
});

describe('POST /chat input limits', () => {
  it('rejects 4001 trimmed characters with text_too_long', async () => {
    const res = await buildServer().inject({ method: 'POST', url: '/chat', payload: { text: 'x'.repeat(4001) } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'text must be 4000 characters or fewer', code: 'text_too_long' });
  });

  it('does not reject exactly 4000 trimmed characters for length', async () => {
    vi.stubEnv('AGENT_INTAKE_URL', '');
    vi.stubEnv('AGENT_INTAKE_KEY', '');
    const res = await buildServer().inject({ method: 'POST', url: '/chat', payload: { text: `  ${'x'.repeat(4000)}  ` } });
    expect(res.json().code).not.toBe('text_too_long');
  });
});

describe('POST /fill public URL', () => {
  it('uses PUBLIC_BASE_URL and strips its trailing slash', async () => {
    vi.stubEnv('PUBLIC_BASE_URL', 'https://benefits.example/base/');
    const res = await buildServer().inject({ method: 'POST', url: '/fill', payload: { profile: valid, program: 'CalFresh' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().pdfUrl).toMatch(/^https:\/\/benefits\.example\/base\/files\/cf285-[0-9a-f-]{36}\.pdf$/);
  });
});
