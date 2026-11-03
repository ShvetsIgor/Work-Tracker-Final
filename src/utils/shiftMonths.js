import { format, isValid, parseISO } from 'date-fns';

/** Keep the current year available, together with every month containing shifts. */
export const getShiftMonths = (shifts, currentDate = new Date()) => {
  const currentYear = currentDate.getFullYear();
  const months = new Map();

  const addMonth = (date) => {
    const monthDate = new Date(date.getFullYear(), date.getMonth(), 1);
    months.set(format(monthDate, 'yyyy-MM'), monthDate);
  };

  for (let month = 0; month < 12; month += 1) {
    addMonth(new Date(currentYear, month, 1));
  }

  shifts.forEach(({ date }) => {
    const shiftDate = typeof date === 'string' ? parseISO(date) : date;
    if (shiftDate instanceof Date && isValid(shiftDate)) addMonth(shiftDate);
  });

  return Array.from(months, ([value, date]) => ({ value, date }))
    .sort((a, b) => b.date - a.date);
};
