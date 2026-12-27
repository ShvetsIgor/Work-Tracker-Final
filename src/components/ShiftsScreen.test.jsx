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

describe('shift screen work pay', () => {
  it('shows saved hourly pay in the month, week and rows without adding tips or bonuses or subtracting expenses', () => {
    const { markup, text } = renderShifts([hourlyShift]);

    // Saved pay is 8 * 30 = 240; current preferences would change the pay,
    // while adding cash/card tips, bonus and expenses would make net income 380.
    expect(text).toContain(`${t.incomeForHours} ${money(240)}`);
    expect(text).toContain(`Week 21 Dec – 27 Dec ${t.incomeForHours} 8:00 · ${money(240)}`);
    expect(rowAmounts(markup, t.incomeForHours).length).toBeGreaterThan(0);
    expect(rowAmounts(markup, t.incomeForHours).every(amount => amount === money(240))).toBe(true);
    expect(text).not.toContain(money(380));
    expect(text).not.toContain(t.netIncome);
    expect(markup).not.toContain(`title="${t.netIncome}"`);

    // Separate recorded tips and expenses remain visible in the compact row.
    expect(text).toContain(money(130));
    expect(text).toContain(`−${money(20)}`);
  });

  it.each([
    { name: 'piece-work', shifts: [pieceWorkShift], total: 540, hours: '3:00' },
    { name: 'mixed', shifts: [hourlyShift, pieceWorkShift], total: 780, hours: '11:00' }
  ])('labels $name month and week totals as work pay', ({ shifts, total, hours }) => {
    const { markup, text } = renderShifts(shifts);

    expect(text).toContain(`${t.baseEarnings} ${money(total)}`);
    expect(text).toContain(`Week 21 Dec – 27 Dec ${t.baseEarnings} ${hours} · ${money(total)}`);
    expect(rowAmounts(markup, t.baseEarnings).length).toBeGreaterThan(0);
    expect(rowAmounts(markup, t.baseEarnings).every(amount => amount === money(540))).toBe(true);
    expect(text).not.toContain(money(total + shifts.length * 140));

    if (shifts.length === 1) {
      expect(text).not.toContain(t.incomeForHours);
    } else {
      expect(rowAmounts(markup, t.incomeForHours).every(amount => amount === money(240))).toBe(true);
    }
  });
});
