import { describe, expect, it } from 'vitest';
import { getShiftMonths } from './shiftMonths';

const currentDate = new Date(2026, 2, 15);

describe('getShiftMonths', () => {
  it('keeps all current-year months available when no shifts exist', () => {
    const months = getShiftMonths([], currentDate);

    expect(months).toHaveLength(12);
    expect(months[0].value).toBe('2026-12');
    expect(months.at(-1).value).toBe('2026-01');
  });

  it('includes recorded months from previous and future years, without duplicates', () => {
    const months = getShiftMonths([
      { date: '2024-01-01' },
      { date: '2025-12-31' },
      { date: '2025-12-01' },
      { date: '2026-03-01' },
      { date: '2027-02-01' }
    ], currentDate);

    expect(months).toHaveLength(15);
    expect(months[0].value).toBe('2027-02');
    expect(months.slice(-2).map(({ value }) => value)).toEqual(['2025-12', '2024-01']);
  });

  it('uses the calendar month at date boundaries and skips malformed dates', () => {
    const months = getShiftMonths([
      { date: '2025-01-01' },
      { date: '2025-02-30' },
      { date: 'not-a-date' },
      { date: null }
    ], currentDate);

    expect(months.at(-1).value).toBe('2025-01');
    expect(months.at(-1).date.getDate()).toBe(1);
    expect(months).toHaveLength(13);
  });
});
