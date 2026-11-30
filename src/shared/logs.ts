/**
 * Page « Logs et erreurs » : types du contrat de l'API de suivi de PoppyTrip
 * (docs/monitoring-api.md dans le dépôt PoppyTrip), validation des réglages (mêmes bornes que le
 * contrat, côté formulaire et côté serveur de ce site) et masquage à l'affichage. Fonctions pures.
 */

export const LOG_LEVELS = ['off', 'error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const EVENT_LEVELS = ['warn', 'info', 'debug'] as const;
export type EventLevel = (typeof EVENT_LEVELS)[number];
export const GROUP_STATUSES = ['open', 'resolved', 'ignored'] as const;
export type GroupStatus = (typeof GROUP_STATUSES)[number];
export const ERROR_SOURCES = ['server', 'client', 'provider', 'webhook'] as const;
export type ErrorSource = (typeof ERROR_SOURCES)[number];

export const LEVEL_LABELS: Record<LogLevel, string> = { off: 'off', error: 'error', warn: 'warn', info: 'info', debug: 'debug' };

/** Ce que chaque niveau enregistre (contrat). */
export const LEVEL_DESCRIPTIONS: Record<LogLevel, string> = {
  off: 'Rien n’est écrit en base (les erreurs restent dans les journaux de Railway).',
  error: 'Erreurs serveur et navigateur, échecs des fournisseurs externes, échecs Stripe, plantages.',
  warn: '+ dégradations : appels lents, quota d’itinéraires à 80 %.',
  info: '+ événements techniques : démarrage et arrêt, fin d’une génération de l’assistant, changements de réglages.',
  debug: '+ échantillon des appels aux fournisseurs ; retour automatique à « info » après la durée choisie.',
};

/** Volume en base à surveiller pour ces niveaux. */
export const LEVEL_VOLUME_WARNING: Partial<Record<LogLevel, string>> = {
  info: 'Volume plus important en base : surveiller la taille des tables du journal.',
  debug: 'Volume important en base : à garder court (retour automatique à « info »).',
};

export const SOURCE_LABELS: Record<ErrorSource, string> = { server: 'Serveur', client: 'Navigateur', provider: 'Fournisseur', webhook: 'Webhook' };
export const STATUS_LABELS: Record<GroupStatus, string> = { open: 'Ouvert', resolved: 'Résolu', ignored: 'Ignoré' };
export const PROVIDER_LABELS: Record<string, string> = {
  ors: 'OpenRouteService',
  geocoding: 'Géocodage',
  ai: 'Assistant IA',
  stripe: 'Stripe',
  exchange: 'Taux de change',
  brevo: 'E-mails (Brevo)',
};

export const levelRank = (level: LogLevel) => LOG_LEVELS.indexOf(level);

/** Le niveau actuel produit-il des événements de ce niveau ? */
export function levelProduces(current: LogLevel, wanted: EventLevel): boolean {
  return current !== 'off' && levelRank(wanted) <= levelRank(current);
}

/* ----- Réglages ----- */

export const SETTINGS_BOUNDS = {
  debugMinutes: { min: 5, max: 240 },
  debugSampleRate: { min: 0.01, max: 1 },
  retentionDays: {
    error: { min: 7, max: 365 },
    warn: { min: 3, max: 90 },
    info: { min: 3, max: 60 },
    debug: { min: 1, max: 14 },
  },
  maxLogEventsPerDay: { min: 1000, max: 500_000 },
} as const;

export interface LogSettingsInput {
  dbLogLevel: LogLevel;
  debugMinutes: number;
  debugSampleRate: number;
  retentionDays: { error: number; warn: number; info: number; debug: number };
  maxLogEventsPerDay: number;
}

export interface LogSettings extends LogSettingsInput {
  debugExpiresAt: string | null;
  updatedAt: string;
  updatedBy: string | null;
  effectiveLevel?: LogLevel;
  history?: { changedAt: string; field: string; oldValue: string | null; newValue: string | null; via: string }[];
}

export interface FieldError {
  field: string;
  message: string;
}

const RETENTION_LABELS = { error: 'erreurs', warn: 'avertissements', info: 'informations', debug: 'debug' } as const;

/**
 * Validation des réglages (bornes du contrat), messages lisibles. Renvoie seulement les champs
 * modifiables, ou la liste des erreurs.
 */
export function validateLogSettings(input: unknown): { ok: true; value: LogSettingsInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const v = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const int = (field: string, value: unknown, min: number, max: number, label: string) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      errors.push({ field, message: `${label} : nombre entier de ${min} à ${max}.` });
    }
  };
  if (typeof v.dbLogLevel !== 'string' || !(LOG_LEVELS as readonly string[]).includes(v.dbLogLevel)) {
    errors.push({ field: 'dbLogLevel', message: 'Niveau : off, error, warn, info ou debug.' });
  }
  int('debugMinutes', v.debugMinutes, SETTINGS_BOUNDS.debugMinutes.min, SETTINGS_BOUNDS.debugMinutes.max, 'Durée du mode debug (minutes)');
  const rate = v.debugSampleRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < SETTINGS_BOUNDS.debugSampleRate.min || rate > SETTINGS_BOUNDS.debugSampleRate.max) {
    errors.push({ field: 'debugSampleRate', message: 'Taux d’échantillonnage debug : de 1 à 100 %.' });
  }
  const retention = (v.retentionDays && typeof v.retentionDays === 'object' ? v.retentionDays : {}) as Record<string, unknown>;
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    const b = SETTINGS_BOUNDS.retentionDays[level];
    int(`retentionDays.${level}`, retention[level], b.min, b.max, `Rétention des ${RETENTION_LABELS[level]} (jours)`);
  }
  int('maxLogEventsPerDay', v.maxLogEventsPerDay, SETTINGS_BOUNDS.maxLogEventsPerDay.min, SETTINGS_BOUNDS.maxLogEventsPerDay.max, 'Plafond d’événements par jour');
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      dbLogLevel: v.dbLogLevel as LogLevel,
      debugMinutes: v.debugMinutes as number,
      debugSampleRate: v.debugSampleRate as number,
      retentionDays: {
        error: retention.error as number,
        warn: retention.warn as number,
        info: retention.info as number,
        debug: retention.debug as number,
      },
      maxLogEventsPerDay: v.maxLogEventsPerDay as number,
    },
  };
}

/** Changement qui demande une confirmation (passage à info, debug ou off). */
export function confirmationFor(from: LogLevel, to: LogLevel): string | null {
  if (from === to) return null;
  if (to === 'off') return 'Passer au niveau « off » : plus rien ne sera écrit en base. Continuer ?';
  if (to === 'debug') return 'Passer au niveau « debug » : volume important en base, retour automatique à « info » à l’échéance. Continuer ?';
  if (to === 'info') return 'Passer au niveau « info » : plus d’événements écrits en base. Continuer ?';
  return null;
}

/** Temps restant avant le retour automatique à « info » (« 42 min », « 1 h 05 min », « expiré »). */
export function countdown(expiresAt: string | null, now: Date): string | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt) - now.getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return 'expiré';
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

/* ----- Affichage ----- */

/**
 * Masque, à l'affichage, ce qui ressemble à une adresse e-mail ou à un jeton (l'API n'en renvoie
 * pas ; défense en profondeur). Le texte est ensuite rendu par React, donc toujours échappé.
 */
export function maskSensitive(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[e-mail]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [masqué]')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[jeton]')
    .replace(/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/g, '[clé]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '[clé]')
    .replace(/\b(api[-_]?key|token|password|secret|signature)=([^&\s"'#]+)/gi, '$1=[masqué]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[jeton]');
}

/* ----- Types des réponses de l'API ----- */

export interface ProviderSummary {
  provider: string;
  calls: number;
  failures: number;
  failureRate: number;
  avgLatencyMs: number;
}

export interface LogsSummary {
  generatedAt: string;
  level: LogLevel;
  storedLevel?: LogLevel;
  debugExpiresAt: string | null;
  counts: { last24h: Record<'error' | 'warn' | 'info' | 'debug', number>; last7d: Record<'error' | 'warn' | 'info' | 'debug', number> };
  openGroups: number;
  errorsPerHour: { hour: string; count: number }[];
  providers: ProviderSummary[];
  orsQuota: { used: number; quota: number };
  tables: { table: string; bytes: number; rowsEstimate: number }[];
}

export interface ErrorGroupItem {
  id: string;
  source: ErrorSource;
  provider: string | null;
  operation: string | null;
  errorClass: string;
  message: string;
  firstSeenAt: string;
  lastSeenAt: string;
  count: number;
  status: GroupStatus;
  release: string | null;
}

export interface ErrorOccurrenceItem {
  id: string;
  errorCode: string;
  occurredAt: string;
  route: string | null;
  httpStatus: number | null;
  durationMs: number | null;
  requestId: string | null;
  release: string | null;
  stack: string | null;
  context: unknown;
}

export interface ErrorGroupDetail extends ErrorGroupItem {
  notifyCount: number;
  lastNotifiedAt: string | null;
  occurrences: ErrorOccurrenceItem[];
}

export interface LogEventItem {
  id: string;
  occurredAt: string;
  level: EventLevel;
  category: string;
  provider: string | null;
  operation: string | null;
  message: string;
  durationMs: number | null;
  requestId: string | null;
  context: unknown;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
