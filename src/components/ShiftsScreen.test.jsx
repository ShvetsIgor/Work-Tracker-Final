import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings } from '@/config/defaults';
import { getTranslation } from '@/i18n/translations';
import { createPaySettings } from '@/utils/calculations';
import { formatCurrency } from '@/utils/formatters';
import ShiftsScreen from './ShiftsScreen';

const useApp = vi.hoisted(() => vi.fn());
vi.mock('@/context/AppContext', () => ({ useApp }));

const settings = {
  ...defaultSettings,
  language: 'en',
  currency: 'USD',
  hourlyRate: 100,
  unpaidLunch: true,
  lunchDuration: 60
};
const t = getTranslation('en');
const hourlyShift = {
  id: 'hourly',
  date: '2026-12-23',
  totalMinutes: 480,
  paySettings: createPaySettings({
    ...defaultSettings,
    hourlyRate: 30,
    enableOvertime: false,
    unpaidLunch: false,
    tipsCardPercent: 20
  }),
  tipsCash: 50,
  tipsCard: 100,
  bonus: 30,
  expenses: [{ type: 'fuel', amount: 20 }]
};
const pieceWorkShift = {
  ...hourlyShift,
  id: 'piece-work',
  date: '2026-12-24',
  totalMinutes: 180,
  earnedAmount: 540,
  paySettings: { ...hourlyShift.paySettings, workType: 'pieceWork' }
};

const normalize = (text) => text.replace(/\s+/g, ' ').trim();
const money = (amount) => normalize(formatCurrency(amount, settings.currency));
const renderShifts = (shifts) => {
  useApp.mockReturnValue({ settings, shifts, t, deleteShift: vi.fn() });
  const markup = renderToStaticMarkup(<ShiftsScreen />);
  return { markup, text: normalize(markup.replace(/<[^>]*>/g, ' ')) };
};
const rowAmounts = (markup, label) => Array.from(
  markup.matchAll(new RegExp(`title="${label}"[^>]*>([^<]*)<`, 'g')),
  ([, value]) => normalize(value)
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 27, 12));
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('shift screen income summaries', () => {
  it('keeps saved hourly pay in the monthly summary and shows net income in the week and daily rows', () => {
    const { markup, text } = renderShifts([hourlyShift]);

    // Saved work pay: 8 * 30 = 240. Net: 240 + 50 + 80 + 30 - 20 = 380.
    expect(text).toContain(`${t.incomeForHours} ${money(240)}`);
    expect(text).toContain(`Week 21 Dec – 27 Dec ${t.netIncome} 8:00 · ${money(380)}`);
    expect(rowAmounts(markup, t.netIncome).length).toBeGreaterThan(0);
    expect(rowAmounts(markup, t.netIncome).every(amount => amount === money(380))).toBe(true);
    expect(rowAmounts(markup, t.incomeForHours)).toEqual([]);
    expect(text).not.toContain(`${t.incomeForHours} ${money(380)}`);

    // Separate recorded tips and expenses remain visible in the compact row.
    expect(text).toContain(money(130));
    expect(text).toContain(`−${money(20)}`);
  });

  it.each([
    { name: 'piece-work', shifts: [pieceWorkShift], workPay: 540, netIncome: 680, dailyNet: [680], hours: '3:00' },
    { name: 'mixed', shifts: [hourlyShift, pieceWorkShift], workPay: 780, netIncome: 1060, dailyNet: [380, 680], hours: '11:00' }
  ])('separates $name monthly work pay from weekly and daily net income', ({ shifts, workPay, netIncome, dailyNet, hours }) => {
    const { markup, text } = renderShifts(shifts);

    expect(text).toContain(`${t.baseEarnings} ${money(workPay)}`);
    expect(text).toContain(`Week 21 Dec – 27 Dec ${t.netIncome} ${hours} · ${money(netIncome)}`);
    expect(new Set(rowAmounts(markup, t.netIncome))).toEqual(new Set(dailyNet.map(money)));
    expect(rowAmounts(markup, t.baseEarnings)).toEqual([]);
    expect(rowAmounts(markup, t.incomeForHours)).toEqual([]);
    expect(text).not.toContain(`${t.baseEarnings} ${money(netIncome)}`);

    if (shifts.length === 1) {
      expect(text).not.toContain(t.incomeForHours);
    }
  });

  it('shows a negative daily and weekly net amount when expenses exceed earnings', () => {
    const deficitShift = {
      ...hourlyShift,
      tipsCash: 0,
      tipsCard: 0,
      bonus: 0,
      expenses: [{ type: 'fuel', amount: 300 }]
    };
    const { markup, text } = renderShifts([deficitShift]);

    expect(text).toContain(`${t.incomeForHours} ${money(240)}`);
    expect(text).toContain(`Week 21 Dec – 27 Dec ${t.netIncome} 8:00 · ${money(-60)}`);
    expect(rowAmounts(markup, t.netIncome).length).toBeGreaterThan(0);
    expect(rowAmounts(markup, t.netIncome).every(amount => amount === money(-60))).toBe(true);
  });

  it('aggregates net income separately for each week while retaining monthly work pay', () => {
    const previousWeekShift = {
      ...hourlyShift,
      id: 'previous-week',
      date: '2026-12-16',
      tipsCash: 0,
      tipsCard: 0,
      bonus: 0,
      expenses: []
    };
    const { markup, text } = renderShifts([hourlyShift, previousWeekShift]);

    expect(text).toContain(`${t.incomeForHours} ${money(480)}`);
    expect(text).toContain(`Week 21 Dec – 27 Dec ${t.netIncome} 8:00 · ${money(380)}`);
    expect(text).toContain(`Week 14 Dec – 20 Dec ${t.netIncome} 8:00 · ${money(240)}`);
    expect(new Set(rowAmounts(markup, t.netIncome))).toEqual(new Set([money(380), money(240)]));
  });
});
