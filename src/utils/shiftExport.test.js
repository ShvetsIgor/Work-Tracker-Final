import { afterEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { defaultSettings } from '@/config/defaults';
import { getTranslation } from '@/i18n/translations';
import { createPaySettings } from './calculations';
import { getDateRange } from './dateUtils';
import { createShiftExport } from './shiftExport';

const t = getTranslation('ru');
const settings = {
  ...defaultSettings,
  workType: 'pieceWork',
  hourlyRate: 100,
  unpaidLunch: true,
  lunchDuration: 60,
  tipsCardPercent: 90
};
const columns = [
  { id: 'date', label: 'date' },
  { id: 'hours', label: 'hours' },
  { id: 'earnings', label: 'incomeForHours' },
  { id: 'netIncome', label: 'netIncome' },
  { id: 'tipsCash', label: 'tipsCash' },
  { id: 'tipsCard', label: 'netTipsCard' },
  { id: 'mileage', label: 'mileage' },
  { id: 'expenses', label: 'expenses' },
  { id: 'bonus', label: 'bonus' },
  { id: 'bonusComment', label: 'bonusComment' }
];
const paySettings = createPaySettings({
  ...defaultSettings,
  hourlyRate: 30,
  enableOvertime: false,
  unpaidLunch: false,
  tipsCardPercent: 35
});
const shifts = [
  {
    date: '2026-12-23',
    totalMinutes: 480,
    paySettings,
    tipsCash: 50,
    tipsCard: 100,
    mileage: 12.5,
    expenses: [{ type: 'fuel', amount: 20 }],
    bonus: 30,
    bonusComment: 'Проверка Excel — бонус שלום'
  },
  {
    date: '2026-12-22',
    totalMinutes: 255,
    paySettings,
    tipsCash: 5,
    tipsCard: 20
  }
];
const dateRange = {
  startDate: new Date(2026, 11, 1),
  endDate: new Date(2026, 11, 28, 23, 59, 59, 999)
};
const createExport = (overrides = {}) => createShiftExport({
  shifts,
  settings,
  columns,
  t,
  dateRange,
  ...overrides
});
const readExport = (workbook) => {
  const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  return XLSX.read(bytes, { type: 'buffer', cellNF: true });
};

afterEach(() => {
  vi.useRealTimers();
});

describe('shift Excel export', () => {
  it.each([
    { period: 'today', expected: 'shifts_2027-01-01_2027-01-01.xlsx' },
    { period: 'thisWeek', expected: 'shifts_2026-12-28_2027-01-01.xlsx' },
    { period: 'thisMonth', expected: 'shifts_2027-01-01_2027-01-01.xlsx' },
    { period: 'custom', expected: 'shifts_2026-11-01_2026-11-30.xlsx' }
  ])('names the $period export after its active local date range', ({ period, expected }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 0, 1, 0, 30));

    // A stale custom selection must not name today's, this week's or this month's export.
    const activeRange = getDateRange(period, '2026-11-01', '2026-11-30');
    expect(createExport({ dateRange: activeRange }).filename).toBe(expected);
  });

  it('writes numeric hours and preserves historical pay and recorded values in the XLSX file', () => {
    const { workbook, filename } = createExport();
    const downloaded = readExport(workbook);
    const sheet = downloaded.Sheets.Shifts;
    const rows = XLSX.utils.sheet_to_json(sheet);

    expect(filename).toBe('shifts_2026-12-01_2026-12-28.xlsx');
    expect(downloaded.SheetNames).toEqual(['Shifts']);
    expect(sheet['!ref']).toBe('A1:J3');
    expect(rows.map(row => row[t.date])).toEqual(['2026-12-22', '2026-12-23']);
    expect(rows.map(row => row[t.hours])).toEqual([4.25, 8]);
    expect(sheet.B2).toMatchObject({ t: 'n', v: 4.25, z: '0.00' });
    expect(sheet.B3).toMatchObject({ t: 'n', v: 8, z: '0.00', w: '8.00' });

    // Current piece-work preferences, lunch and deduction must not recalculate saved hourly shifts.
    expect(rows.map(row => row[t.incomeForHours])).toEqual([127.5, 240]);
    expect(rows.map(row => row[t.netIncome])).toEqual([145.5, 365]);
    expect(rows.map(row => row[t.netTipsCard])).toEqual([13, 65]);
    expect(rows.reduce((sum, row) => sum + row[t.hours], 0)).toBe(12.25);
    expect(rows.reduce((sum, row) => sum + row[t.netIncome], 0)).toBe(510.5);
    expect(rows[1]).toMatchObject({
      [t.tipsCash]: 50,
      [t.mileage]: 12.5,
      [t.expenses]: 20,
      [t.bonus]: 30,
      [t.bonusComment]: 'Проверка Excel — бонус שלום'
    });
    for (const address of ['C2', 'D2', 'E2', 'F2', 'G2', 'H2', 'I2', 'C3', 'D3', 'E3', 'F3', 'G3', 'H3', 'I3']) {
      expect(sheet[address].t).toBe('n');
    }
  });

  it('keeps only selected columns and preserves minute precision when Excel sums hours', () => {
    const { workbook } = createExport({
      columns: columns.slice(0, 2),
      shifts: [21, 22, 23].map(day => ({
        date: `2026-12-${day}`,
        totalMinutes: 20,
        paySettings
      }))
    });
    const sheet = readExport(workbook).Sheets.Shifts;
    const rows = XLSX.utils.sheet_to_json(sheet);

    expect(sheet['!ref']).toBe('A1:B4');
    expect(Object.keys(rows[0])).toEqual([t.date, t.hours]);
    expect(rows.map(row => row[t.hours])).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(rows.reduce((sum, row) => sum + row[t.hours], 0)).toBeCloseTo(1, 12);
    expect(sheet.B2).toMatchObject({ t: 'n', z: '0.00', w: '0.33' });
  });
});
