import { describe, expect, it } from 'vitest';
import { confirmationFor, countdown, levelProduces, maskSensitive, validateLogSettings } from './logs.js';

const valid = {
  dbLogLevel: 'warn',
  debugMinutes: 60,
  debugSampleRate: 0.1,
  retentionDays: { error: 30, warn: 14, info: 14, debug: 2 },
  maxLogEventsPerDay: 50_000,
};

describe('réglages du journal', () => {
  it('valeurs du contrat acceptées ; champs en lecture seule ignorés', () => {
    expect(validateLogSettings({ ...valid, debugExpiresAt: null, updatedAt: 'x' })).toEqual({ ok: true, value: valid });
  });

  it('bornes du contrat, messages lisibles par champ', () => {
    const r = validateLogSettings({ ...valid, dbLogLevel: 'trace', debugMinutes: 241, debugSampleRate: 0, retentionDays: { error: 6, warn: 91, info: 3, debug: 15 }, maxLogEventsPerDay: 999 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.field)).toEqual([
      'dbLogLevel',
      'debugMinutes',
      'debugSampleRate',
      'retentionDays.error',
      'retentionDays.warn',
      'retentionDays.debug',
      'maxLogEventsPerDay',
    ]);
    expect(r.errors[1]!.message).toBe('Durée du mode debug (minutes) : nombre entier de 5 à 240.');
  });

  it('confirmation pour info, debug et off ; compte à rebours', () => {
    expect(confirmationFor('error', 'warn')).toBeNull();
    expect(confirmationFor('error', 'off')).toContain('plus rien ne sera écrit en base');
    expect(confirmationFor('warn', 'debug')).toContain('debug');
    expect(confirmationFor('debug', 'debug')).toBeNull();
    const now = new Date('2027-07-11T10:00:00Z');
    expect(countdown('2027-07-11T10:42:00Z', now)).toBe('42 min');
    expect(countdown('2027-07-11T11:05:00Z', now)).toBe('1 h 05 min');
    expect(countdown('2027-07-11T09:00:00Z', now)).toBe('expiré');
    expect(countdown(null, now)).toBeNull();
  });

  it('niveau trop bas pour le journal', () => {
    expect(levelProduces('error', 'warn')).toBe(false);
    expect(levelProduces('warn', 'warn')).toBe(true);
    expect(levelProduces('info', 'debug')).toBe(false);
    expect(levelProduces('off', 'warn')).toBe(false);
  });
});

describe('masquage à l’affichage', () => {
  it('e-mails, jetons, clés et paramètres sensibles masqués ; le reste intact', () => {
    const out = maskSensitive('Échec pour ana@example.com Bearer abc.def token=xyz123 sk_test_abcdefghij après 812 ms');
    expect(out).toBe('Échec pour [e-mail] Bearer [masqué] token=[masqué] [clé] après 812 ms');
    expect(maskSensitive(null)).toBe('');
  });
});
