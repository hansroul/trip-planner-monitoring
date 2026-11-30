import { z } from 'zod';
import { safeError } from '../logger.js';

/**
 * Client de l'API de suivi de PoppyTrip (`/internal/monitoring`, contrat docs/monitoring-api.md
 * du dépôt PoppyTrip), appelé UNIQUEMENT par ce serveur : le jeton n'est jamais envoyé au
 * navigateur ni journalisé, l'URL complète n'apparaît dans aucun message.
 *
 * Délai de 8 s ; une seule nouvelle tentative sur erreur réseau (jamais sur une réponse HTTP,
 * 4xx comme 5xx). Les réponses sont vérifiées (Zod) avant d'être renvoyées au front.
 */

export const API_TIMEOUT_MS = 8000;

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type ApiErrorKind = 'not_configured' | 'unreachable' | 'refused' | 'disabled' | 'not_found' | 'rate_limited' | 'invalid' | 'server' | 'unexpected';

/** Erreur traduite en message simple (sans jeton ni URL). */
export class PoppyTripApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status: number,
    readonly fields: { field: string; message: string }[] = [],
  ) {
    super(message);
    this.name = 'PoppyTripApiError';
  }
}

export interface ApiSettings {
  baseUrl: string;
  token: string;
}

const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    fields: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
  }),
});

/** Traduction d'une réponse en erreur, selon le contrat. */
export function translateHttpError(status: number, body: unknown): PoppyTripApiError {
  const parsed = errorBody.safeParse(body);
  const code = parsed.success ? parsed.data.error.code : null;
  const fields = parsed.success ? (parsed.data.error.fields ?? []) : [];
  if (status === 401 || status === 403) return new PoppyTripApiError('refused', 'Jeton refusé par l’API PoppyTrip.', 502);
  if (status === 404 && code === 'not_found' && parsed.success && parsed.data.error.message !== 'Introuvable') {
    // Jamais 404 vers le front : pour lui, une 404 signifie « session expirée ».
    return new PoppyTripApiError('not_found', parsed.data.error.message, 400);
  }
  if (status === 404) {
    return new PoppyTripApiError('disabled', 'API de suivi désactivée côté PoppyTrip (MONITORING_API_TOKEN absent ou trop court).', 502);
  }
  if (status === 429) return new PoppyTripApiError('rate_limited', 'Trop de requêtes vers l’API PoppyTrip : réessaie dans une minute.', 429);
  if (status === 422) {
    return new PoppyTripApiError('invalid', parsed.success ? parsed.data.error.message : 'Requête refusée par l’API PoppyTrip.', 400, fields);
  }
  if (status >= 500) return new PoppyTripApiError('server', 'L’API PoppyTrip est en erreur.', 502);
  return new PoppyTripApiError('unexpected', `Réponse inattendue de l’API PoppyTrip (HTTP ${status}).`, 502);
}

let fetchImpl: FetchLike = (url, init) => fetch(url, init);
/** Pour les tests : remplace l'appel réseau. */
export function setPoppyTripFetch(f: FetchLike): void {
  fetchImpl = f;
}

export interface RequestOptions {
  method?: 'GET' | 'PATCH' | 'PUT';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export class PoppyTripApi {
  constructor(
    private readonly settings: ApiSettings | null,
    private readonly log: { warn(obj: object, msg: string): void } = { warn: () => undefined },
  ) {}

  get configured(): boolean {
    return this.settings !== null;
  }

  async request<T>(path: string, schema: z.ZodType<T>, options: RequestOptions = {}): Promise<T> {
    if (!this.settings) {
      throw new PoppyTripApiError('not_configured', 'API PoppyTrip non configurée (POPPYTRIP_API_URL et POPPYTRIP_API_TOKEN).', 503);
    }
    const url = new URL(`${this.settings.baseUrl}/internal/monitoring${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = { authorization: `Bearer ${this.settings.token}`, accept: 'application/json' };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const init = { method, headers, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) };

    let response: Awaited<ReturnType<FetchLike>> | null = null;
    for (let attempt = 0; attempt < 2 && !response; attempt += 1) {
      try {
        response = await fetchImpl(url.toString(), { ...init, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      } catch (err) {
        // Erreur réseau ou délai dépassé : une seule nouvelle tentative.
        this.log.warn({ err: safeError(err), path, attempt }, 'API PoppyTrip injoignable');
        if (attempt === 1) throw new PoppyTripApiError('unreachable', 'API PoppyTrip injoignable.', 502);
      }
    }
    const body: unknown = await response!.json().catch(() => null);
    if (!response!.ok) throw translateHttpError(response!.status, body);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new PoppyTripApiError('unexpected', 'Réponse inattendue de l’API PoppyTrip.', 502);
    return parsed.data;
  }
}

/* ----- Schémas des réponses (contrat) ----- */

const level = z.enum(['off', 'error', 'warn', 'info', 'debug']);
const counts = z.object({ error: z.number(), warn: z.number(), info: z.number(), debug: z.number() });
const iso = z.string().max(40);
const optionalText = z.string().nullable();

export const summarySchema = z.object({
  generatedAt: iso,
  level,
  storedLevel: level.optional(),
  debugExpiresAt: iso.nullable(),
  counts: z.object({ last24h: counts, last7d: counts }),
  openGroups: z.number(),
  errorsPerHour: z.array(z.object({ hour: iso, count: z.number() })),
  providers: z.array(z.object({ provider: z.string(), calls: z.number(), failures: z.number(), failureRate: z.number(), avgLatencyMs: z.number() })),
  orsQuota: z.object({ used: z.number(), quota: z.number() }),
  tables: z.array(z.object({ table: z.string(), bytes: z.number(), rowsEstimate: z.number() })),
});

const groupItem = z.object({
  id: z.string(),
  source: z.enum(['server', 'client', 'provider', 'webhook']),
  provider: optionalText,
  operation: optionalText,
  errorClass: z.string(),
  message: z.string(),
  firstSeenAt: iso,
  lastSeenAt: iso,
  count: z.number(),
  status: z.enum(['open', 'resolved', 'ignored']),
  release: optionalText,
});
export const groupItemSchema = groupItem;
export const groupPageSchema = z.object({ items: z.array(groupItem), nextCursor: z.string().nullable() });
export const groupDetailSchema = groupItem.extend({
  notifyCount: z.number(),
  lastNotifiedAt: iso.nullable(),
  occurrences: z.array(
    z.object({
      id: z.string(),
      errorCode: z.string(),
      occurredAt: iso,
      route: optionalText,
      httpStatus: z.number().nullable(),
      durationMs: z.number().nullable(),
      requestId: optionalText,
      release: optionalText,
      stack: optionalText,
      context: z.unknown(),
    }),
  ),
});

export const logPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      occurredAt: iso,
      level: z.enum(['warn', 'info', 'debug']),
      category: z.string(),
      provider: optionalText,
      operation: optionalText,
      message: z.string(),
      durationMs: z.number().nullable(),
      requestId: optionalText,
      context: z.unknown(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export const providerStatsSchema = z.object({
  items: z.array(
    z.object({
      bucketStart: iso,
      provider: z.string(),
      calls: z.number(),
      failures: z.number(),
      timeouts: z.number(),
      rateLimited: z.number(),
      quotaExhausted: z.number(),
      failureRate: z.number(),
      avgLatencyMs: z.number(),
    }),
  ),
  nextCursor: z.null(),
});

export const settingsSchema = z.object({
  dbLogLevel: level,
  debugMinutes: z.number(),
  debugSampleRate: z.number(),
  retentionDays: z.object({ error: z.number(), warn: z.number(), info: z.number(), debug: z.number() }),
  maxLogEventsPerDay: z.number(),
  debugExpiresAt: iso.nullable(),
  updatedAt: iso,
  updatedBy: z.string().nullable(),
  effectiveLevel: level.optional(),
  history: z
    .array(z.object({ changedAt: iso, field: z.string(), oldValue: z.string().nullable(), newValue: z.string().nullable(), via: z.string() }))
    .optional(),
});
