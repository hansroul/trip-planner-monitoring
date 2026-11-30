import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LogSettings, LogsSummary } from '../shared/logs.js';
import { GroupsTable, LevelTooLow, SettingsForm, StateMessage, SummaryView } from './logs.js';

/** Affichage de la page « Logs et erreurs » : états (chargement, vide, erreur, niveau trop bas). */

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

describe('états d’affichage', () => {
  it('chargement, vide, erreur de l’API', () => {
    expect(html(createElement(StateMessage, { loading: true, error: null, empty: false, emptyText: 'Rien' }))).toContain('Chargement…');
    expect(html(createElement(StateMessage, { loading: false, error: null, empty: true, emptyText: 'Aucun groupe d’erreurs pour ces filtres.' }))).toContain(
      'Aucun groupe d’erreurs pour ces filtres.',
    );
    const error = html(createElement(StateMessage, { loading: false, error: 'API PoppyTrip injoignable.', empty: false, emptyText: '' }));
    expect(error).toContain('role="alert"');
    expect(error).toContain('API PoppyTrip injoignable.');
  });

  it('niveau trop bas : message clair ; rien quand le niveau suffit', () => {
    expect(html(createElement(LevelTooLow, { current: 'error', wanted: 'warn' }))).toContain(
      'Le niveau actuel est « error » : les avertissements ne sont pas enregistrés. Change le niveau dans l’onglet Réglages.',
    );
    expect(html(createElement(LevelTooLow, { current: 'info', wanted: 'warn' }))).toBe('');
  });
});

describe('contenu', () => {
  it('résumé : cartes, badge du niveau, % d’échec mis en évidence dès 20 %', () => {
    const summary: LogsSummary = {
      generatedAt: '2027-07-11T10:00:00.000Z',
      level: 'warn',
      debugExpiresAt: null,
      counts: { last24h: { error: 3, warn: 7, info: 0, debug: 0 }, last7d: { error: 9, warn: 20, info: 0, debug: 0 } },
      openGroups: 2,
      errorsPerHour: [
        { hour: '2027-07-11T08:00:00.000Z', count: 1 },
        { hour: '2027-07-11T09:00:00.000Z', count: 3 },
      ],
      providers: [
        { provider: 'ors', calls: 10, failures: 2, failureRate: 0.2, avgLatencyMs: 500 },
        { provider: 'geocoding', calls: 40, failures: 1, failureRate: 0.025, avgLatencyMs: 120 },
      ],
      orsQuota: { used: 1700, quota: 2000 },
      tables: [{ table: 'log_events', bytes: 2 * 1024 * 1024, rowsEstimate: 1500 }],
    };
    const out = html(createElement(SummaryView, { summary }));
    expect(out).toContain('Erreurs (24 h)');
    expect(out).toContain('level-badge level-warn');
    expect(out).toContain('OpenRouteService');
    expect(out).toMatch(/class="num status critical">20 %/);
    expect(out).not.toMatch(/status critical">2,5 %/);
    expect(out).toContain('1 700 / 2 000');
  });

  it('textes reçus masqués et échappés (aucun HTML injecté)', () => {
    const out = html(
      createElement(GroupsTable, {
        items: [
          {
            id: 'g1',
            source: 'client',
            provider: null,
            operation: null,
            errorClass: 'TypeError',
            message: '<img src=x onerror=alert(1)> pour ana@example.com',
            firstSeenAt: '2027-07-11T08:00:00.000Z',
            lastSeenAt: '2027-07-11T09:00:00.000Z',
            count: 4,
            status: 'open',
            release: null,
          },
        ],
        onOpen: () => undefined,
      }),
    );
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
    expect(out).not.toContain('ana@example.com');
    expect(out).toContain('[e-mail]');
  });

  it('réglages : compte à rebours du mode debug et avertissement de volume', () => {
    const settings: LogSettings = {
      dbLogLevel: 'debug',
      effectiveLevel: 'debug',
      debugMinutes: 60,
      debugSampleRate: 0.1,
      retentionDays: { error: 30, warn: 14, info: 14, debug: 2 },
      maxLogEventsPerDay: 50000,
      debugExpiresAt: '2027-07-11T10:42:00.000Z',
      updatedAt: '2027-07-11T09:42:00.000Z',
      updatedBy: 'monitoring',
    };
    const out = html(createElement(SettingsForm, { settings, onSave: async () => undefined, now: new Date('2027-07-11T10:00:00.000Z') }));
    expect(out).toContain('retour automatique à « info » dans 42 min');
    expect(out).toContain('Volume important en base');
  });
});
