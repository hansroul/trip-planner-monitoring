import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ERROR_SOURCES,
  EVENT_LEVELS,
  GROUP_STATUSES,
  LEVEL_DESCRIPTIONS,
  LEVEL_VOLUME_WARNING,
  LOG_LEVELS,
  PROVIDER_LABELS,
  SETTINGS_BOUNDS,
  SOURCE_LABELS,
  STATUS_LABELS,
  confirmationFor,
  countdown,
  levelProduces,
  maskSensitive,
  validateLogSettings,
  type ErrorGroupDetail,
  type ErrorGroupItem,
  type EventLevel,
  type FieldError,
  type GroupStatus,
  type LogEventItem,
  type LogLevel,
  type LogSettings,
  type LogsSummary,
  type Page,
} from '../shared/logs.js';
import { RequestError, getJson, send } from './api.js';
import { Card, LineChart, Progress, Tile } from './charts.js';
import { fmtBytes, fmtDateTime } from './format.js';

/**
 * Page « Logs et erreurs » : résumé, groupes d'erreurs, journal par niveau et réglages, relayés
 * par le serveur de ce site depuis l'API de suivi de PoppyTrip. Rafraîchissement toutes les 30 s
 * (suspendu quand l'onglet du navigateur est caché) et bouton « Actualiser ». Tout texte reçu est
 * rendu par React (échappé) et passe par `maskSensitive`.
 */

export const LOGS_REFRESH_MS = 30_000;
type Tab = 'resume' | 'erreurs' | 'journal' | 'reglages';
const TABS: { id: Tab; label: string }[] = [
  { id: 'resume', label: 'Résumé' },
  { id: 'erreurs', label: 'Erreurs' },
  { id: 'journal', label: 'Journal' },
  { id: 'reglages', label: 'Réglages' },
];

const providerLabel = (p: string | null) => (p ? (PROVIDER_LABELS[p] ?? p) : '—');
const fmtInt = (n: number) => new Intl.NumberFormat('fr-BE').format(n);
const fmtRate = (r: number) => `${new Intl.NumberFormat('fr-BE', { maximumFractionDigits: 1 }).format(r * 100)} %`;
const dayStart = (d: string) => (d ? `${d}T00:00:00.000Z` : undefined);
const dayEnd = (d: string) => (d ? `${d}T23:59:59.999Z` : undefined);

function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Erreur inattendue';
}

function copy(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

/* ------------------------------------------------------------------------------------------ */
/* Briques d'affichage (pures : testées par rendu statique)                                    */
/* ------------------------------------------------------------------------------------------ */

export function LevelBadge({ level }: { level: LogLevel }) {
  return <span className={`level-badge level-${level}`}>{level}</span>;
}

export function StateMessage({ loading, error, empty, emptyText, children }: { loading: boolean; error: string | null; empty: boolean; emptyText: string; children?: ReactNode }) {
  if (error) {
    return (
      <p className="banner error" role="alert">
        {error}
      </p>
    );
  }
  if (loading) return <p aria-live="polite">Chargement…</p>;
  if (empty) return <p className="empty">{emptyText}</p>;
  return <>{children}</>;
}

/** Message quand le niveau actuel ne produit pas les événements demandés. */
export function LevelTooLow({ current, wanted }: { current: LogLevel; wanted: EventLevel }) {
  if (levelProduces(current, wanted)) return null;
  const what = wanted === 'warn' ? 'les avertissements ne sont pas enregistrés' : wanted === 'info' ? 'les événements « info » ne sont pas enregistrés' : 'les événements « debug » ne sont pas enregistrés';
  return (
    <p className="banner info" role="note">
      Le niveau actuel est « {current} » : {what}. Change le niveau dans l’onglet Réglages.
    </p>
  );
}

export function SummaryView({ summary }: { summary: LogsSummary }) {
  const tableBytes = summary.tables.reduce((s, t) => s + t.bytes, 0);
  const tableRows = summary.tables.reduce((s, t) => s + t.rowsEstimate, 0);
  const quotaPct = summary.orsQuota.quota > 0 ? (summary.orsQuota.used / summary.orsQuota.quota) * 100 : 0;
  const left = countdown(summary.debugExpiresAt, new Date());
  return (
    <>
      <div className="tiles">
        <Tile label="Erreurs (24 h)" value={fmtInt(summary.counts.last24h.error)} sub={`${fmtInt(summary.counts.last7d.error)} sur 7 jours`} />
        <Tile label="Avertissements (24 h)" value={fmtInt(summary.counts.last24h.warn)} sub={`${fmtInt(summary.counts.last7d.warn)} sur 7 jours`} />
        <Tile label="Groupes d’erreurs ouverts" value={fmtInt(summary.openGroups)} />
        <Tile label="Niveau du journal" value={<LevelBadge level={summary.level} />} sub={summary.level === 'debug' && left ? `retour à « info » dans ${left}` : undefined} />
        <Tile label="Tables du journal" value={fmtBytes(tableBytes)} sub={`${fmtInt(tableRows)} lignes (estimation)`} />
      </div>
      <div className="grid">
        <Card title="Erreurs par heure (7 jours)">
          <LineChart
            title="Erreurs par heure sur 7 jours"
            labels={summary.errorsPerHour.map((h) => h.hour)}
            series={[{ key: 'errors', label: 'Erreurs', values: summary.errorsPerHour.map((h) => h.count) }]}
            formatValue={fmtInt}
            formatLabel={(l) => fmtDateTime(l, { day: 'numeric', month: 'short', hour: '2-digit' })}
            bars
          />
        </Card>
        <Card title="Fournisseurs externes (24 h)">
          {summary.providers.length === 0 ? (
            <p className="empty">Aucun appel enregistré sur 24 h.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <caption>Appels, échecs et latence moyenne par fournisseur</caption>
                <thead>
                  <tr>
                    <th scope="col">Fournisseur</th>
                    <th scope="col" className="num">Appels</th>
                    <th scope="col" className="num">Échecs</th>
                    <th scope="col" className="num">Latence moyenne</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.providers.map((p) => (
                    <tr key={p.provider}>
                      <td>{providerLabel(p.provider)}</td>
                      <td className="num">{fmtInt(p.calls)}</td>
                      <td className={`num${p.failureRate >= 0.2 ? ' status critical' : ''}`}>{fmtRate(p.failureRate)}</td>
                      <td className="num">{fmtInt(p.avgLatencyMs)} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="note">
            Quota d’itinéraires (OpenRouteService) aujourd’hui : {fmtInt(summary.orsQuota.used)} / {fmtInt(summary.orsQuota.quota)}
          </p>
          <Progress
            percent={quotaPct}
            level={quotaPct >= 90 ? 'critical' : quotaPct >= 80 ? 'warn' : 'ok'}
            label={`Quota d’itinéraires : ${Math.round(quotaPct)} % utilisé`}
          />
        </Card>
      </div>
    </>
  );
}

export function GroupsTable({ items, onOpen }: { items: ErrorGroupItem[]; onOpen: (id: string) => void }) {
  return (
    <div className="table-wrap tall">
      <table>
        <caption>Groupes d’erreurs, dernière occurrence d’abord</caption>
        <thead>
          <tr>
            <th scope="col">Dernière</th>
            <th scope="col">Première</th>
            <th scope="col" className="num">Nombre</th>
            <th scope="col">Classe</th>
            <th scope="col">Fournisseur</th>
            <th scope="col">Message</th>
            <th scope="col">Statut</th>
          </tr>
        </thead>
        <tbody>
          {items.map((g) => (
            <tr key={g.id}>
              <td>{fmtDateTime(g.lastSeenAt)}</td>
              <td>{fmtDateTime(g.firstSeenAt)}</td>
              <td className="num">{fmtInt(g.count)}</td>
              <td>{maskSensitive(g.errorClass)}</td>
              <td>{g.provider ? providerLabel(g.provider) : SOURCE_LABELS[g.source]}</td>
              <td className="wrap">
                <button type="button" className="link" onClick={() => onOpen(g.id)} aria-label={`Détail du groupe ${maskSensitive(g.errorClass)}`}>
                  {maskSensitive(g.message)}
                </button>
              </td>
              <td>{STATUS_LABELS[g.status]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function GroupDetailView({ detail, onStatus, busy }: { detail: ErrorGroupDetail; onStatus: (status: GroupStatus) => void; busy: boolean }) {
  return (
    <>
      <dl className="facts">
        <dt>Source</dt>
        <dd>{SOURCE_LABELS[detail.source]}</dd>
        <dt>Fournisseur</dt>
        <dd>{providerLabel(detail.provider)}{detail.operation ? ` · ${maskSensitive(detail.operation)}` : ''}</dd>
        <dt>Classe</dt>
        <dd>{maskSensitive(detail.errorClass)}</dd>
        <dt>Occurrences</dt>
        <dd>{fmtInt(detail.count)} (du {fmtDateTime(detail.firstSeenAt)} au {fmtDateTime(detail.lastSeenAt)})</dd>
        <dt>Statut</dt>
        <dd>{STATUS_LABELS[detail.status]}</dd>
        <dt>Version</dt>
        <dd>{detail.release ?? '—'}</dd>
        <dt>Message</dt>
        <dd className="wrap">{maskSensitive(detail.message)}</dd>
      </dl>
      <div className="actions">
        {detail.status === 'open' ? (
          <>
            <button type="button" disabled={busy} onClick={() => onStatus('resolved')}>
              Marquer résolu
            </button>
            <button type="button" disabled={busy} onClick={() => onStatus('ignored')}>
              Ignorer
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => onStatus('open')}>
            Rouvrir
          </button>
        )}
      </div>
      <h3>50 dernières occurrences</h3>
      {detail.occurrences.length === 0 ? (
        <p className="empty">Aucune occurrence conservée (30 jours par défaut).</p>
      ) : (
        <ul className="occurrences">
          {detail.occurrences.map((o) => (
            <li key={o.id}>
              <div className="occ-head">
                <strong>{fmtDateTime(o.occurredAt)}</strong>
                <span>{o.route ? maskSensitive(o.route) : '—'}</span>
                <span>HTTP {o.httpStatus ?? '—'}</span>
                <span>{o.durationMs !== null ? `${fmtInt(o.durationMs)} ms` : '—'}</span>
                <span>code {o.errorCode}</span>
                <span>version {o.release ?? '—'}</span>
              </div>
              {o.requestId ? (
                <div className="occ-request">
                  requête <code>{maskSensitive(o.requestId)}</code>{' '}
                  <button type="button" className="link" onClick={() => copy(o.requestId!)}>
                    Copier l’identifiant
                  </button>
                </div>
              ) : null}
              {o.stack ? (
                <details>
                  <summary>Pile d’appels (tronquée)</summary>
                  <pre className="stack">{maskSensitive(o.stack)}</pre>
                  <button type="button" onClick={() => copy(maskSensitive(o.stack))}>
                    Copier
                  </button>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function EventsTable({ items }: { items: LogEventItem[] }) {
  return (
    <div className="table-wrap tall">
      <table>
        <caption>Événements, les plus récents d’abord</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Niveau</th>
            <th scope="col">Catégorie</th>
            <th scope="col">Fournisseur</th>
            <th scope="col">Message</th>
            <th scope="col" className="num">Durée</th>
            <th scope="col">Requête</th>
          </tr>
        </thead>
        <tbody>
          {items.map((e) => (
            <tr key={e.id}>
              <td>{fmtDateTime(e.occurredAt, { dateStyle: 'short', timeStyle: 'medium' })}</td>
              <td>
                <span className={`level-badge level-${e.level}`}>{e.level}</span>
              </td>
              <td>{maskSensitive(e.category)}</td>
              <td>{providerLabel(e.provider)}{e.operation ? ` · ${maskSensitive(e.operation)}` : ''}</td>
              <td className="wrap">{maskSensitive(e.message)}</td>
              <td className="num">{e.durationMs !== null ? `${fmtInt(e.durationMs)} ms` : '—'}</td>
              <td>
                {e.requestId ? (
                  <button type="button" className="link" onClick={() => copy(e.requestId!)} aria-label={`Copier l’identifiant de requête ${maskSensitive(e.requestId)}`}>
                    Copier
                  </button>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Onglets                                                                                     */
/* ------------------------------------------------------------------------------------------ */

function useLoader<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    load()
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => alive && setError(errorText(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading: loading && data === null };
}

function SummaryTab({ refresh, onSession }: { refresh: number; onSession: (e: unknown) => boolean }) {
  const { data, error, loading } = useLoader(() => getJson<LogsSummary>('api/logs/summary', { background: refresh > 0 }).catch(rethrow(onSession)), [refresh]);
  return (
    <StateMessage loading={loading} error={error} empty={false} emptyText="">
      {data ? <SummaryView summary={data} /> : null}
    </StateMessage>
  );
}

const rethrow = (onSession: (e: unknown) => boolean) => (e: unknown): never => {
  onSession(e);
  throw e;
};

function ErrorsTab({ refresh, onSession }: { refresh: number; onSession: (e: unknown) => boolean }) {
  const [filters, setFilters] = useState({ status: 'open', source: '', provider: '', q: '', from: '', to: '' });
  const [draft, setDraft] = useState(filters);
  const [items, setItems] = useState<ErrorGroupItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState<string | null>(null);

  const path = useCallback(
    (cursor?: string) =>
      `api/logs/error-groups${query({ status: filters.status, source: filters.source, provider: filters.provider, q: filters.q.trim(), from: dayStart(filters.from), to: dayEnd(filters.to), cursor, limit: 50 })}`,
    [filters],
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    getJson<Page<ErrorGroupItem>>(path(), { background: refresh > 0 })
      .then((page) => {
        if (!alive) return;
        setItems(page.items);
        setNext(page.nextCursor);
        setError(null);
      })
      .catch((e: unknown) => alive && !onSession(e) && setError(errorText(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [path, refresh, onSession]);

  const more = () => {
    if (!next) return;
    getJson<Page<ErrorGroupItem>>(path(next))
      .then((page) => {
        setItems((prev) => [...prev, ...page.items]);
        setNext(page.nextCursor);
      })
      .catch((e: unknown) => !onSession(e) && setError(errorText(e)));
  };

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setFilters(draft);
  };

  return (
    <>
      <form className="filters" onSubmit={apply} aria-label="Filtres des erreurs">
        <label>
          Statut
          <select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
            <option value="">Tous</option>
            {GROUP_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Source
          <select value={draft.source} onChange={(e) => setDraft({ ...draft, source: e.target.value })}>
            <option value="">Toutes</option>
            {ERROR_SOURCES.map((s) => (
              <option key={s} value={s}>
                {SOURCE_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Fournisseur
          <select value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
            <option value="">Tous</option>
            {Object.entries(PROVIDER_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          Texte
          <input type="search" maxLength={200} value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} />
        </label>
        <label>
          Du
          <input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
        </label>
        <label>
          Au
          <input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
        </label>
        <button type="submit">Filtrer</button>
      </form>
      <StateMessage loading={loading && items.length === 0} error={error} empty={!loading && items.length === 0} emptyText="Aucun groupe d’erreurs pour ces filtres.">
        <GroupsTable items={items} onOpen={setOpenId} />
        {next ? (
          <button type="button" className="more" onClick={more}>
            Charger plus
          </button>
        ) : null}
      </StateMessage>
      {openId ? (
        <GroupDrawer
          id={openId}
          onClose={() => setOpenId(null)}
          onChanged={(g) => setItems((prev) => prev.map((x) => (x.id === g.id ? { ...x, status: g.status } : x)))}
          onSession={onSession}
        />
      ) : null}
    </>
  );
}

function GroupDrawer({ id, onClose, onChanged, onSession }: { id: string; onClose: () => void; onChanged: (g: ErrorGroupItem) => void; onSession: (e: unknown) => boolean }) {
  const [detail, setDetail] = useState<ErrorGroupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDetail(null);
    getJson<ErrorGroupDetail>(`api/logs/error-groups/${id}`)
      .then(setDetail)
      .catch((e: unknown) => !onSession(e) && setError(errorText(e)));
    closeRef.current?.focus();
  }, [id, onSession]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const setStatus = async (status: GroupStatus) => {
    const question = status === 'resolved' ? 'Marquer ce groupe comme résolu ?' : status === 'ignored' ? 'Ignorer ce groupe (plus aucune alerte) ?' : 'Rouvrir ce groupe ?';
    if (!window.confirm(question)) return;
    setBusy(true);
    try {
      const g = await send<ErrorGroupItem>('PATCH', `api/logs/error-groups/${id}`, { status });
      setDetail((d) => (d ? { ...d, status: g.status } : d));
      onChanged(g);
    } catch (e) {
      if (!onSession(e)) setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="drawer" role="dialog" aria-modal="false" aria-labelledby="drawer-title">
      <div className="drawer-head">
        <h2 id="drawer-title">Détail du groupe</h2>
        <button ref={closeRef} type="button" onClick={onClose}>
          Fermer
        </button>
      </div>
      <StateMessage loading={!detail && !error} error={error} empty={false} emptyText="">
        {detail ? <GroupDetailView detail={detail} onStatus={(s) => void setStatus(s)} busy={busy} /> : null}
      </StateMessage>
    </aside>
  );
}

function JournalTab({ refresh, level, onSession }: { refresh: number; level: LogLevel | null; onSession: (e: unknown) => boolean }) {
  const [filters, setFilters] = useState({ level: 'debug' as EventLevel, category: '', provider: '', requestId: '', from: '', to: '' });
  const [draft, setDraft] = useState(filters);
  const [items, setItems] = useState<LogEventItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const path = useCallback(
    (cursor?: string) =>
      `api/logs/events${query({ level: filters.level, category: filters.category.trim(), provider: filters.provider, requestId: filters.requestId.trim(), from: dayStart(filters.from), to: dayEnd(filters.to), cursor, limit: 100 })}`,
    [filters],
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    getJson<Page<LogEventItem>>(path(), { background: refresh > 0 })
      .then((page) => {
        if (!alive) return;
        setItems(page.items);
        setNext(page.nextCursor);
        setError(null);
      })
      .catch((e: unknown) => alive && !onSession(e) && setError(errorText(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [path, refresh, onSession]);

  const more = () => {
    if (!next) return;
    getJson<Page<LogEventItem>>(path(next))
      .then((page) => {
        setItems((prev) => [...prev, ...page.items]);
        setNext(page.nextCursor);
      })
      .catch((e: unknown) => !onSession(e) && setError(errorText(e)));
  };

  return (
    <>
      {level ? <LevelTooLow current={level} wanted="warn" /> : null}
      <form
        className="filters"
        onSubmit={(e) => {
          e.preventDefault();
          setFilters(draft);
        }}
        aria-label="Filtres du journal"
      >
        <label>
          Niveau minimum
          <select value={draft.level} onChange={(e) => setDraft({ ...draft, level: e.target.value as EventLevel })}>
            {EVENT_LEVELS.map((l) => (
              <option key={l} value={l}>
                {l === 'warn' ? 'warn (avertissements)' : l === 'info' ? 'info (+ avertissements)' : 'debug (tout)'}
              </option>
            ))}
          </select>
        </label>
        <label>
          Catégorie
          <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}>
            <option value="">Toutes</option>
            {['provider', 'assistant', 'system', 'billing', 'security'].map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          Fournisseur
          <select value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
            <option value="">Tous</option>
            {Object.entries(PROVIDER_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          Identifiant de requête
          <input type="search" maxLength={64} value={draft.requestId} onChange={(e) => setDraft({ ...draft, requestId: e.target.value })} />
        </label>
        <label>
          Du
          <input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
        </label>
        <label>
          Au
          <input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
        </label>
        <button type="submit">Filtrer</button>
      </form>
      <StateMessage loading={loading && items.length === 0} error={error} empty={!loading && items.length === 0} emptyText="Aucun événement pour ces filtres.">
        <EventsTable items={items} />
        {next ? (
          <button type="button" className="more" onClick={more}>
            Charger plus
          </button>
        ) : null}
      </StateMessage>
    </>
  );
}

export function SettingsForm({
  settings,
  onSave,
  now = new Date(),
}: {
  settings: LogSettings;
  onSave: (value: LogSettings, from: LogLevel) => Promise<void>;
  now?: Date;
}) {
  const [form, setForm] = useState({
    dbLogLevel: settings.dbLogLevel,
    debugMinutes: String(settings.debugMinutes),
    samplePercent: String(Math.round(settings.debugSampleRate * 100)),
    error: String(settings.retentionDays.error),
    warn: String(settings.retentionDays.warn),
    info: String(settings.retentionDays.info),
    debug: String(settings.retentionDays.debug),
    maxLogEventsPerDay: String(settings.maxLogEventsPerDay),
  });
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const effective = settings.effectiveLevel ?? settings.dbLogLevel;
  const left = effective === 'debug' ? countdown(settings.debugExpiresAt, now) : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    const candidate = {
      dbLogLevel: form.dbLogLevel,
      debugMinutes: Number(form.debugMinutes),
      debugSampleRate: Number(form.samplePercent) / 100,
      retentionDays: { error: Number(form.error), warn: Number(form.warn), info: Number(form.info), debug: Number(form.debug) },
      maxLogEventsPerDay: Number(form.maxLogEventsPerDay),
    };
    const v = validateLogSettings(candidate);
    if (!v.ok) return setErrors(v.errors);
    const question = confirmationFor(effective, v.value.dbLogLevel);
    if (question && !window.confirm(question)) return;
    setErrors([]);
    setBusy(true);
    try {
      await onSave({ ...settings, ...v.value }, effective);
      setSaved(true);
    } catch (err) {
      // La saisie reste ; l'erreur est affichée.
      setErrors(err instanceof RequestError && err.fields.length ? err.fields : [{ field: '', message: errorText(err) }]);
    } finally {
      setBusy(false);
    }
  };

  const num = (key: keyof typeof form, label: string, min: number, max: number, suffix?: string) => (
    <label>
      {label}
      <span className="input-suffix">
        <input type="number" inputMode="numeric" min={min} max={max} step={1} required value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
        {suffix ? <span>{suffix}</span> : null}
      </span>
    </label>
  );

  return (
    <form className="settings" onSubmit={(e) => void submit(e)} aria-label="Réglages du journal">
      <fieldset>
        <legend>Niveau du journal en base</legend>
        {left ? (
          <p className="banner info" role="status">
            Mode debug actif : retour automatique à « info » dans {left}.
          </p>
        ) : null}
        <ul className="levels">
          {LOG_LEVELS.map((l) => (
            <li key={l}>
              <label>
                <input type="radio" name="level" value={l} checked={form.dbLogLevel === l} onChange={() => setForm({ ...form, dbLogLevel: l })} />
                <LevelBadge level={l} />
                <span className="level-text">
                  {LEVEL_DESCRIPTIONS[l]}
                  {LEVEL_VOLUME_WARNING[l] ? <em className="volume"> {LEVEL_VOLUME_WARNING[l]}</em> : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <fieldset className="settings-grid">
        <legend>Mode debug et conservation</legend>
        {num('debugMinutes', 'Durée du mode debug', SETTINGS_BOUNDS.debugMinutes.min, SETTINGS_BOUNDS.debugMinutes.max, 'min')}
        {num('samplePercent', 'Échantillonnage debug', 1, 100, '%')}
        {num('error', 'Rétention des erreurs', SETTINGS_BOUNDS.retentionDays.error.min, SETTINGS_BOUNDS.retentionDays.error.max, 'jours')}
        {num('warn', 'Rétention warn', SETTINGS_BOUNDS.retentionDays.warn.min, SETTINGS_BOUNDS.retentionDays.warn.max, 'jours')}
        {num('info', 'Rétention info', SETTINGS_BOUNDS.retentionDays.info.min, SETTINGS_BOUNDS.retentionDays.info.max, 'jours')}
        {num('debug', 'Rétention debug', SETTINGS_BOUNDS.retentionDays.debug.min, SETTINGS_BOUNDS.retentionDays.debug.max, 'jours')}
        {num('maxLogEventsPerDay', 'Plafond d’événements par jour', SETTINGS_BOUNDS.maxLogEventsPerDay.min, SETTINGS_BOUNDS.maxLogEventsPerDay.max)}
      </fieldset>
      {errors.length > 0 ? (
        <ul className="field-errors" role="alert">
          {errors.map((er, i) => (
            <li key={`${er.field}-${i}`} className="field-error">
              {er.message}
            </li>
          ))}
        </ul>
      ) : null}
      {saved ? (
        <p className="banner info" role="status">
          Réglages enregistrés (appliqués en moins d’une minute).
        </p>
      ) : null}
      <button type="submit" disabled={busy}>
        {busy ? 'Enregistrement…' : 'Enregistrer'}
      </button>
    </form>
  );
}

function SettingsTab({ onSession, onLevel }: { onSession: (e: unknown) => boolean; onLevel: (l: LogLevel) => void }) {
  const [settings, setSettings] = useState<LogSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    getJson<LogSettings>('api/logs/settings')
      .then((s) => {
        setSettings(s);
        onLevel(s.effectiveLevel ?? s.dbLogLevel);
      })
      .catch((e: unknown) => !onSession(e) && setError(errorText(e)));
  }, [onSession, onLevel]);

  // Compte à rebours du mode debug.
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  const save = async (value: LogSettings) => {
    const saved = await send<LogSettings>('PUT', 'api/logs/settings', {
      dbLogLevel: value.dbLogLevel,
      debugMinutes: value.debugMinutes,
      debugSampleRate: value.debugSampleRate,
      retentionDays: value.retentionDays,
      maxLogEventsPerDay: value.maxLogEventsPerDay,
    });
    setSettings(saved);
    onLevel(saved.effectiveLevel ?? saved.dbLogLevel);
  };

  return (
    <StateMessage loading={!settings && !error} error={error} empty={false} emptyText="">
      {settings ? (
        <>
          <SettingsForm key={settings.updatedAt} settings={settings} onSave={save} now={now} />
          {settings.history && settings.history.length > 0 ? (
            <Card title="20 derniers changements">
              <div className="table-wrap">
                <table>
                  <caption>Historique des réglages</caption>
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Réglage</th>
                      <th scope="col">Avant</th>
                      <th scope="col">Après</th>
                      <th scope="col">Par</th>
                    </tr>
                  </thead>
                  <tbody>
                    {settings.history.map((h, i) => (
                      <tr key={`${h.changedAt}-${h.field}-${i}`}>
                        <td>{fmtDateTime(h.changedAt)}</td>
                        <td>{h.field}</td>
                        <td>{h.oldValue ?? '—'}</td>
                        <td>{h.newValue ?? '—'}</td>
                        <td>{h.via}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : null}
        </>
      ) : null}
    </StateMessage>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Page                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export function LogsPage({ onSessionExpired }: { onSessionExpired: (e: unknown) => boolean }) {
  const [tab, setTab] = useState<Tab>('resume');
  const [refresh, setRefresh] = useState(0);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [level, setLevel] = useState<LogLevel | null>(null);

  useEffect(() => {
    getJson<{ configured: boolean }>('api/logs/status')
      .then((s) => setConfigured(s.configured))
      .catch((e: unknown) => onSessionExpired(e));
  }, [onSessionExpired]);

  // Niveau actuel (message du journal quand il ne produit pas d'événements).
  useEffect(() => {
    if (!configured) return;
    getJson<LogsSummary>('api/logs/summary', { background: true })
      .then((s) => setLevel(s.level))
      .catch(() => undefined);
  }, [configured, refresh]);

  // Rafraîchissement toutes les 30 s, suspendu quand l'onglet du navigateur est caché.
  useEffect(() => {
    let timer: number | null = null;
    const start = () => {
      if (timer === null) timer = window.setInterval(() => setRefresh((r) => r + 1), LOGS_REFRESH_MS);
    };
    const stop = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : stop());
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return (
    <section className="block" aria-labelledby="b-logs">
      <div className="logs-head">
        <h2 id="b-logs">Logs et erreurs</h2>
        <button type="button" onClick={() => setRefresh((r) => r + 1)}>
          Actualiser
        </button>
      </div>
      <p className="lead">
        Journal d’erreurs et événements de PoppyTrip, lus par ce serveur depuis l’API de suivi (données techniques seulement, actualisées toutes les 30 s).
      </p>
      {configured === false ? (
        <p className="banner info" role="status">
          API PoppyTrip non configurée : définir POPPYTRIP_API_URL et POPPYTRIP_API_TOKEN (voir le README).
        </p>
      ) : (
        <>
          <div className="tabs" role="tablist" aria-label="Sections">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} aria-pressed={tab === t.id} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          <div role="tabpanel">
            {tab === 'resume' ? <SummaryTab refresh={refresh} onSession={onSessionExpired} /> : null}
            {tab === 'erreurs' ? <ErrorsTab refresh={refresh} onSession={onSessionExpired} /> : null}
            {tab === 'journal' ? <JournalTab refresh={refresh} level={level} onSession={onSessionExpired} /> : null}
            {tab === 'reglages' ? <SettingsTab onSession={onSessionExpired} onLevel={setLevel} /> : null}
          </div>
        </>
      )}
    </section>
  );
}
