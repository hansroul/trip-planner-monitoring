import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { registerApi } from '../src/server/routes/api.js';
import { PoppyTripApi, PoppyTripApiError, setPoppyTripFetch, summarySchema, type FetchLike } from '../src/server/services/poppytripApi.js';
import { BASE, TEST_ORIGIN, cookieHeader, createTestApp, login, type TestApp } from './helpers/app.js';

/** Page « Logs et erreurs » : client de l'API PoppyTrip et routes internes (simulateur local). */

const API_URL = 'https://poppytrip.example.test';
const API_TOKEN = 'jeton-fictif-api-poppytrip-9f3k2m7q1z';

const SUMMARY = {
  generatedAt: '2027-07-11T10:00:00.000Z',
  level: 'error',
  debugExpiresAt: null,
  counts: { last24h: { error: 3, warn: 0, info: 0, debug: 0 }, last7d: { error: 9, warn: 0, info: 0, debug: 0 } },
  openGroups: 2,
  errorsPerHour: [{ hour: '2027-07-11T09:00:00.000Z', count: 3 }],
  providers: [{ provider: 'ors', calls: 10, failures: 2, failureRate: 0.2, avgLatencyMs: 500 }],
  orsQuota: { used: 10, quota: 2000 },
  tables: [{ table: 'log_events', bytes: 8192, rowsEstimate: 0 }],
};
const SETTINGS = {
  dbLogLevel: 'error',
  debugMinutes: 60,
  debugSampleRate: 0.1,
  retentionDays: { error: 30, warn: 14, info: 14, debug: 2 },
  maxLogEventsPerDay: 50000,
  debugExpiresAt: null,
  updatedAt: '2027-07-11T10:00:00.000Z',
  updatedBy: 'migration',
  history: [],
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** Simulateur de l'API de suivi (réponses du contrat), jamais déployé. */
function simulator(handler: (call: Call) => { status: number; body: unknown } | Error) {
  const calls: Call[] = [];
  const fetchLike: FetchLike = async (url, init) => {
    const call = { url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) };
    calls.push(call);
    const result = handler(call);
    if (result instanceof Error) throw result;
    return { ok: result.status >= 200 && result.status < 300, status: result.status, json: async () => result.body };
  };
  return { calls, fetchLike };
}

const settings = { baseUrl: API_URL, token: API_TOKEN };

describe('client de l’API PoppyTrip', () => {
  it('jeton en Bearer, préfixe /internal/monitoring, réponse vérifiée', async () => {
    const sim = simulator(() => ({ status: 200, body: SUMMARY }));
    setPoppyTripFetch(sim.fetchLike);
    const summary = await new PoppyTripApi(settings).request('/summary', summarySchema);
    expect(summary.openGroups).toBe(2);
    expect(sim.calls[0]!.url).toBe(`${API_URL}/internal/monitoring/summary`);
    expect(sim.calls[0]!.headers.authorization).toBe(`Bearer ${API_TOKEN}`);
  });

  it('une seule nouvelle tentative sur erreur réseau ; message simple, sans jeton ni URL', async () => {
    let n = 0;
    const flaky = simulator(() => (n++ === 0 ? new TypeError('fetch failed') : { status: 200, body: SUMMARY }));
    setPoppyTripFetch(flaky.fetchLike);
    await new PoppyTripApi(settings).request('/summary', summarySchema);
    expect(flaky.calls).toHaveLength(2);

    const down = simulator(() => new TypeError('fetch failed'));
    setPoppyTripFetch(down.fetchLike);
    const err = await new PoppyTripApi(settings).request('/summary', summarySchema).catch((e: unknown) => e);
    expect(down.calls).toHaveLength(2);
    expect(err).toBeInstanceOf(PoppyTripApiError);
    expect((err as Error).message).toBe('API PoppyTrip injoignable.');
    expect((err as Error).message).not.toContain(API_TOKEN);
    expect((err as Error).message).not.toContain('example.test');
  });

  it('jamais de nouvelle tentative sur une réponse 4xx ; erreurs traduites', async () => {
    const cases: [number, unknown, string][] = [
      [401, { error: { code: 'unauthorized', message: 'Jeton manquant' } }, 'Jeton refusé par l’API PoppyTrip.'],
      [403, { error: { code: 'forbidden', message: 'Jeton refusé' } }, 'Jeton refusé par l’API PoppyTrip.'],
      [429, { error: { code: 'rate_limited', message: 'Trop de requêtes' } }, 'Trop de requêtes vers l’API PoppyTrip : réessaie dans une minute.'],
      [404, { error: { code: 'not_found', message: 'Introuvable' } }, 'API de suivi désactivée côté PoppyTrip (MONITORING_API_TOKEN absent ou trop court).'],
      [500, null, 'L’API PoppyTrip est en erreur.'],
    ];
    for (const [status, body, message] of cases) {
      const sim = simulator(() => ({ status, body }));
      setPoppyTripFetch(sim.fetchLike);
      const err = await new PoppyTripApi(settings).request('/summary', summarySchema).catch((e: unknown) => e);
      expect((err as Error).message).toBe(message);
      expect(sim.calls).toHaveLength(1);
    }
    const bad = simulator(() => ({ status: 200, body: { pas: 'le contrat' } }));
    setPoppyTripFetch(bad.fetchLike);
    expect(((await new PoppyTripApi(settings).request('/summary', summarySchema).catch((e: unknown) => e)) as Error).message).toBe(
      'Réponse inattendue de l’API PoppyTrip.',
    );
  });
});

describe('routes internes /api/logs', () => {
  let t: TestApp;
  let sid: string;
  let csrf: string;
  let sim: ReturnType<typeof simulator>;

  beforeAll(async () => {
    t = await createTestApp({ registerApi, env: { POPPYTRIP_API_URL: API_URL, POPPYTRIP_API_TOKEN: API_TOKEN } });
    sid = (await login(t)).sessionCookie!;
    csrf = (await t.app.inject({ url: `${BASE}/api/session`, headers: cookieHeader(sid) })).json<{ csrfToken: string }>().csrfToken;
  });
  afterAll(async () => {
    await t.close();
  });
  afterEach(() => {
    sim = undefined as never;
  });

  const write = (method: 'PUT' | 'PATCH', url: string, payload: unknown, withCsrf = true) =>
    t.app.inject({
      method,
      url: `${BASE}${url}`,
      payload: payload as Record<string, unknown>,
      headers: { ...cookieHeader(sid), origin: TEST_ORIGIN, ...(withCsrf ? { 'x-csrf-token': csrf } : {}) },
    });

  it('sans session : 404 identique partout, rien n’est demandé à PoppyTrip', async () => {
    sim = simulator(() => ({ status: 200, body: SUMMARY }));
    setPoppyTripFetch(sim.fetchLike);
    for (const [method, url] of [
      ['GET', '/api/logs/summary'],
      ['GET', '/api/logs/error-groups'],
      ['GET', '/api/logs/settings'],
      ['PUT', '/api/logs/settings'],
      ['PATCH', '/api/logs/error-groups/00000000-0000-4000-8000-000000000000'],
    ] as const) {
      const res = await t.app.inject({ method, url: `${BASE}${url}` });
      expect(res.statusCode).toBe(404);
      expect(res.body).toBe('Not Found');
    }
    expect(sim.calls).toHaveLength(0);
  });

  it('résumé gardé 15 s au plus, no-store ; le jeton n’atteint jamais le navigateur', async () => {
    sim = simulator(() => ({ status: 200, body: SUMMARY }));
    setPoppyTripFetch(sim.fetchLike);
    const first = await t.app.inject({ url: `${BASE}/api/logs/summary`, headers: cookieHeader(sid) });
    const second = await t.app.inject({ url: `${BASE}/api/logs/summary`, headers: cookieHeader(sid) });
    expect(first.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(sim.calls).toHaveLength(1);
    expect(first.headers['cache-control']).toContain('no-store');
    expect(first.body).not.toContain(API_TOKEN);
    expect((await t.app.inject({ url: `${BASE}/api/logs/status`, headers: cookieHeader(sid) })).json()).toEqual({ configured: true });
  });

  it('filtres validés ici avant tout appel ; liste relayée telle quelle', async () => {
    sim = simulator(() => ({ status: 200, body: { items: [], nextCursor: null } }));
    setPoppyTripFetch(sim.fetchLike);
    const ok = await t.app.inject({ url: `${BASE}/api/logs/error-groups?status=open&source=client&limit=20`, headers: cookieHeader(sid) });
    expect(ok.statusCode).toBe(200);
    expect(sim.calls[0]!.url).toBe(`${API_URL}/internal/monitoring/error-groups?status=open&source=client&limit=20`);
    for (const q of ['limit=500', 'status=deleted', 'from=2027-01-01T00:00:00Z&to=2027-03-01T00:00:00Z', 'inconnu=1']) {
      expect((await t.app.inject({ url: `${BASE}/api/logs/error-groups?${q}`, headers: cookieHeader(sid) })).statusCode).toBe(400);
    }
    expect(sim.calls).toHaveLength(1);
  });

  it('réglages : CSRF exigé, validation côté serveur du site, puis PUT vers PoppyTrip', async () => {
    sim = simulator((call) => ({ status: 200, body: call.method === 'PUT' ? { ...SETTINGS, ...JSON.parse(call.body ?? '{}'), updatedBy: 'monitoring' } : SETTINGS }));
    setPoppyTripFetch(sim.fetchLike);
    const body = { dbLogLevel: 'warn', debugMinutes: 60, debugSampleRate: 0.1, retentionDays: { error: 30, warn: 14, info: 14, debug: 2 }, maxLogEventsPerDay: 50000 };
    expect((await write('PUT', '/api/logs/settings', body, false)).statusCode).toBe(403);
    const invalid = await write('PUT', '/api/logs/settings', { ...body, debugMinutes: 1 });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().fields[0]).toEqual({ field: 'debugMinutes', message: 'Durée du mode debug (minutes) : nombre entier de 5 à 240.' });
    expect(sim.calls).toHaveLength(0);
    const saved = await write('PUT', '/api/logs/settings', body);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().dbLogLevel).toBe('warn');
    expect(sim.calls[0]).toMatchObject({ method: 'PUT', url: `${API_URL}/internal/monitoring/settings` });
    expect(JSON.parse(sim.calls[0]!.body!)).toEqual(body);
  });

  it('erreurs de PoppyTrip traduites ; un groupe inconnu ne répond jamais 404 (réservé à la session)', async () => {
    sim = simulator(() => ({ status: 422, body: { error: { code: 'invalid_settings', message: 'Réglages invalides', fields: [{ field: 'debugMinutes', message: 'x' }] } } }));
    setPoppyTripFetch(sim.fetchLike);
    const body = { dbLogLevel: 'warn', debugMinutes: 60, debugSampleRate: 0.1, retentionDays: { error: 30, warn: 14, info: 14, debug: 2 }, maxLogEventsPerDay: 50000 };
    const refused = await write('PUT', '/api/logs/settings', body);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: 'Réglages invalides', fields: [{ field: 'debugMinutes', message: 'x' }] });

    sim = simulator(() => ({ status: 404, body: { error: { code: 'not_found', message: 'Groupe introuvable' } } }));
    setPoppyTripFetch(sim.fetchLike);
    const missing = await write('PATCH', '/api/logs/error-groups/00000000-0000-4000-8000-000000000000', { status: 'resolved' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toBe('Groupe introuvable');

    sim = simulator(() => ({ status: 403, body: { error: { code: 'forbidden', message: 'Jeton refusé' } } }));
    setPoppyTripFetch(sim.fetchLike);
    const refusedToken = await t.app.inject({ url: `${BASE}/api/logs/error-groups/00000000-0000-4000-8000-000000000000`, headers: cookieHeader(sid) });
    expect(refusedToken.statusCode).toBe(502);
    expect(refusedToken.json().error).toBe('Jeton refusé par l’API PoppyTrip.');
  });
});

describe('API PoppyTrip non configurée', () => {
  it('statut « non configurée » et 503 avec un message clair', async () => {
    const t = await createTestApp({ registerApi });
    try {
      const sid = (await login(t)).sessionCookie!;
      expect((await t.app.inject({ url: `${BASE}/api/logs/status`, headers: cookieHeader(sid) })).json()).toEqual({ configured: false });
      const res = await t.app.inject({ url: `${BASE}/api/logs/summary`, headers: cookieHeader(sid) });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('API PoppyTrip non configurée (POPPYTRIP_API_URL et POPPYTRIP_API_TOKEN).');
    } finally {
      await t.close();
    }
  });
});
