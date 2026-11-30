import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ERROR_SOURCES, EVENT_LEVELS, GROUP_STATUSES, validateLogSettings } from '../../shared/logs.js';
import type { AppContext } from '../app.js';
import { writeAudit } from '../db/audit.js';
import { safeError } from '../logger.js';
import { TtlCache } from '../services/cache.js';
import {
  PoppyTripApi,
  PoppyTripApiError,
  groupDetailSchema,
  groupItemSchema,
  groupPageSchema,
  logPageSchema,
  providerStatsSchema,
  settingsSchema,
  summarySchema,
} from '../services/poppytripApi.js';

/**
 * Page « Logs et erreurs » : routes internes du front (préfixe + /api/logs), protégées par la
 * connexion à compte unique (crochet global de app.ts ; modifications : origine + jeton CSRF).
 * Elles relaient l'API de suivi de PoppyTrip côté serveur : le jeton ne quitte jamais ce serveur.
 * Données gardées 15 s au plus en mémoire (résumé, statistiques, réglages).
 */
export const LOGS_CACHE_TTL_MS = 15_000;

const MAX_RANGE_MS = 31 * 24 * 3600_000;
const isoDate = z.string().max(40).refine((v) => Number.isFinite(Date.parse(v)), 'date invalide');
const cursor = z.string().max(300).regex(/^[A-Za-z0-9_-]+$/).optional();
const limit = z.coerce.number().int().min(1).max(200).default(50);
const provider = z.string().max(40).regex(/^[a-z0-9_-]+$/).optional();

function withRange<T extends z.ZodRawShape>(shape: T) {
  return z
    .strictObject({ ...shape, from: isoDate.optional(), to: isoDate.optional() })
    .refine((v) => {
      const r = v as { from?: string; to?: string };
      if (!r.from) return true;
      const to = r.to ? Date.parse(r.to) : Date.now();
      return to >= Date.parse(r.from) && to - Date.parse(r.from) <= MAX_RANGE_MS;
    }, 'Période de 31 jours au plus, début avant la fin.');
}

const groupsQuery = withRange({
  status: z.enum(GROUP_STATUSES).optional(),
  source: z.enum(ERROR_SOURCES).optional(),
  provider,
  q: z.string().max(200).optional(),
  cursor,
  limit,
});
const eventsQuery = withRange({
  level: z.enum(EVENT_LEVELS).optional(),
  category: z.string().max(40).regex(/^[a-z0-9_-]+$/).optional(),
  provider,
  requestId: z.string().max(64).regex(/^[A-Za-z0-9._-]+$/).optional(),
  cursor,
  limit,
});
const statsQuery = withRange({ provider, bucket: z.enum(['5m', '1h']).optional() });
const groupId = z.strictObject({ id: z.uuid() });
const patchBody = z.strictObject({ status: z.enum(GROUP_STATUSES) });

/** Erreur de l'API → réponse simple pour le front (jamais le jeton ni l'URL). */
function sendApiError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PoppyTripApiError) {
    return reply.code(err.status).send({ error: err.message, ...(err.fields.length ? { fields: err.fields } : {}) });
  }
  throw err;
}

export async function registerLogsApi(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const api = new PoppyTripApi(ctx.config.poppytrip, app.log);
  const cache = new TtlCache<unknown>(LOGS_CACHE_TTL_MS, 20);
  const invalid = (reply: FastifyReply, error: z.ZodError) => reply.code(400).send({ error: error.issues[0]?.message ?? 'Requête invalide' });

  app.get('/logs/status', async () => ({ configured: api.configured }));

  app.get('/logs/summary', async (_req, reply) => {
    try {
      return await cache.get('summary', () => api.request('/summary', summarySchema));
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  app.get('/logs/error-groups', async (req, reply) => {
    const q = groupsQuery.safeParse(req.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      return await api.request('/error-groups', groupPageSchema, { query: q.data });
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  app.get('/logs/error-groups/:id', async (req, reply) => {
    const p = groupId.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'Identifiant invalide' });
    try {
      return await api.request(`/error-groups/${p.data.id}`, groupDetailSchema);
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  app.patch('/logs/error-groups/:id', async (req, reply) => {
    const p = groupId.safeParse(req.params);
    const b = patchBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Identifiant invalide' });
    if (!b.success) return reply.code(400).send({ error: 'Statut invalide' });
    try {
      const group = await api.request(`/error-groups/${p.data.id}`, groupItemSchema, { method: 'PATCH', body: b.data });
      cache.clear();
      await writeAudit(ctx.pools.app, { event: 'logs_group_status', outcome: 'success', ip: req.ip, details: { status: b.data.status } }).catch(
        (e: unknown) => req.log.error({ err: safeError(e) }, 'audit impossible'),
      );
      return group;
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  app.get('/logs/events', async (req, reply) => {
    const q = eventsQuery.safeParse(req.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      return await api.request('/logs', logPageSchema, { query: q.data });
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  app.get('/logs/provider-stats', async (req, reply) => {
    const q = statsQuery.safeParse(req.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      const key = `stats|${q.data.provider ?? ''}|${q.data.bucket ?? ''}|${q.data.from ?? ''}|${q.data.to ?? ''}`;
      return await cache.get(key, () => api.request('/provider-stats', providerStatsSchema, { query: q.data }));
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  app.get('/logs/settings', async (_req, reply) => {
    try {
      return await cache.get('settings', () => api.request('/settings', settingsSchema));
    } catch (err) {
      return sendApiError(reply, err);
    }
  });

  // Validation ici aussi (mêmes bornes que le contrat), avant tout appel à PoppyTrip.
  app.put('/logs/settings', async (req, reply) => {
    const v = validateLogSettings(req.body);
    if (!v.ok) return reply.code(400).send({ error: v.errors[0]!.message, fields: v.errors });
    try {
      const saved = await api.request('/settings', settingsSchema, { method: 'PUT', body: v.value });
      cache.clear();
      await writeAudit(ctx.pools.app, { event: 'logs_settings', outcome: 'success', ip: req.ip, details: { level: v.value.dbLogLevel } }).catch(
        (e: unknown) => req.log.error({ err: safeError(e) }, 'audit impossible'),
      );
      return saved;
    } catch (err) {
      return sendApiError(reply, err);
    }
  });
}
