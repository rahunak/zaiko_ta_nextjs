import { describe, expect, it } from 'bun:test';

import {
  daysBetween,
  isExternalRef,
  normalizeName,
  normalizePhone,
  parseBookingPayload,
  parseSlotsQuery,
} from './validation';

describe('parseSlotsQuery', () => {
  it('принимает диапазон до 14 дней', () => {
    expect(parseSlotsQuery(new URLSearchParams({
      serviceName: 'Ламинирование ресниц',
      from: '2026-12-08',
      to: '2026-12-14',
    }))).toEqual({
      ok: true,
      serviceName: 'Ламинирование ресниц',
      durationMin: null,
      from: '2026-12-08',
      to: '2026-12-14',
    });
  });

  it('принимает длительность без названия услуги', () => {
    expect(parseSlotsQuery(new URLSearchParams({
      durationMin: '60',
      from: '2026-12-08',
      to: '2026-12-09',
    }))).toEqual({
      ok: true,
      serviceName: null,
      durationMin: 60,
      from: '2026-12-08',
      to: '2026-12-09',
    });
  });

  it('отклоняет нечисловую и запредельную длительность', () => {
    const base = { from: '2026-12-08', to: '2026-12-09' };

    for (const durationMin of ['abc', '15.5', '0', '10', '481', '', '-60']) {
      expect(parseSlotsQuery(new URLSearchParams({ durationMin, ...base }))).toEqual({
        ok: false,
        error: 'invalid_service',
      });
    }
  });

  it('предпочитает услугу длительности', () => {
    expect(parseSlotsQuery(new URLSearchParams({
      serviceName: 'Ламинирование ресниц',
      durationMin: '240',
      from: '2026-12-08',
      to: '2026-12-08',
    }))).toEqual({
      ok: true,
      serviceName: 'Ламинирование ресниц',
      durationMin: null,
      from: '2026-12-08',
      to: '2026-12-08',
    });
  });

  it('отклоняет диапазон длиннее 14 дней', () => {
    expect(parseSlotsQuery(new URLSearchParams({
      serviceName: 'Услуга',
      from: '2026-12-01',
      to: '2026-12-20',
    }))).toEqual({ ok: false, error: 'range_too_long' });
  });

  it('отклоняет обратный диапазон и кривые даты', () => {
    expect(parseSlotsQuery(new URLSearchParams({
      serviceName: 'Услуга',
      from: '2026-12-10',
      to: '2026-12-08',
    }))).toEqual({ ok: false, error: 'invalid_range' });

    expect(parseSlotsQuery(new URLSearchParams({
      serviceName: 'Услуга',
      from: '10.12.2026',
      to: '2026-12-12',
    }))).toEqual({ ok: false, error: 'invalid_date' });
  });

  it('требует услугу или длительность', () => {
    expect(parseSlotsQuery(new URLSearchParams({
      from: '2026-12-08',
      to: '2026-12-09',
    }))).toEqual({ ok: false, error: 'invalid_service' });

    expect(parseSlotsQuery(new URLSearchParams({
      serviceName: 'x'.repeat(121),
      from: '2026-12-08',
      to: '2026-12-09',
    }))).toEqual({ ok: false, error: 'invalid_service_name' });
  });
});

describe('parseBookingPayload', () => {
  const valid = {
    externalRef: 'ai-2f0c1b4e-1111-4222-8333-444455556666',
    serviceName: 'Ламинирование ресниц',
    clientName: 'Анна',
    clientPhone: '+375 (29) 123-45-67',
    date: '2026-12-08',
    time: '10:00',
    comment: '  Из   чата  ',
  };

  it('принимает корректную запись и нормализует поля', () => {
    expect(parseBookingPayload(valid)).toEqual({
      ok: true,
      value: {
        externalRef: valid.externalRef,
        serviceName: 'Ламинирование ресниц',
        clientName: 'Анна',
        clientPhone: '+375291234567',
        date: '2026-12-08',
        time: '10:00',
        comment: 'Из чата',
      },
    });
  });

  it('требует телефон и имя', () => {
    expect(parseBookingPayload({ ...valid, clientPhone: '' })).toEqual({
      ok: false,
      error: 'invalid_contact',
    });
    expect(parseBookingPayload({ ...valid, clientName: '1' })).toEqual({
      ok: false,
      error: 'invalid_contact',
    });
  });

  it('защищает ключ идемпотентности от свободного текста', () => {
    expect(isExternalRef('ai-abc')).toBe(false);
    expect(isExternalRef('booking-1')).toBe(false);
    expect(isExternalRef(valid.externalRef)).toBe(true);
    expect(parseBookingPayload({ ...valid, externalRef: 'ai-x' })).toEqual({
      ok: false,
      error: 'invalid_external_ref',
    });
  });

  it('отклоняет неверный слот и не-объект', () => {
    expect(parseBookingPayload({ ...valid, time: '25:00' })).toEqual({
      ok: false,
      error: 'invalid_slot',
    });
    expect(parseBookingPayload(null)).toEqual({ ok: false, error: 'invalid_body' });
  });
});

describe('helpers', () => {
  it('считает дни между ключами', () => {
    expect(daysBetween('2026-12-08', '2026-12-14')).toBe(6);
    expect(daysBetween('2026-12-14', '2026-12-08')).toBe(-6);
    expect(daysBetween('nope', '2026-12-08')).toBeNull();
  });

  it('нормализует телефон и имя', () => {
    expect(normalizePhone('80 29 123 45 67')).toBe('+80291234567');
    expect(normalizePhone('123')).toBeNull();
    expect(normalizeName('  Анна   Иванова ')).toBe('Анна Иванова');
    expect(normalizeName('123')).toBeNull();
  });
});
