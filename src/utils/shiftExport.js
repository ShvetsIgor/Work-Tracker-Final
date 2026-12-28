import * as XLSX from 'xlsx';
import { format } from 'date-fns';
import {
  calculateShiftBaseEarnings,
  calculateShiftNetIncome,
  calculateShiftNetTipsCard,
  calculateTotalExpenses,
  getShiftPaySettings
} from './calculations';

export const createShiftExport = ({ shifts, settings, columns, t, dateRange }) => {
  const data = [...shifts]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(shift => {
      const values = {
        date: shift.date,
        hours: (shift.totalMinutes || 0) / 60,
        earnings: calculateShiftBaseEarnings(shift, settings),
        netIncome: calculateShiftNetIncome(shift, settings),
        tipsCash: shift.tipsCash || 0,
        tipsCard: calculateShiftNetTipsCard(shift, settings),
        mileage: shift.mileage || 0,
        expenses: calculateTotalExpenses(shift.expenses),
        bonus: shift.bonus || 0,
        bonusComment: shift.bonusComment || '',
        orders: getShiftPaySettings(shift, settings).workType === 'pieceWork'
          ? shift.ordersCount || 0
          : ''
      };

      return Object.fromEntries(columns.map(({ id, label }) => [
        t[label] || t[id] || id,
        values[id]
      ]));
    });

  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(data);
  worksheet['!cols'] = columns.map(({ id, label }) => ({
    wch: Math.max((t[label] || t[id] || id).length + 2, 12)
  }));

  const hoursColumn = columns.findIndex(({ id }) => id === 'hours');
  if (hoursColumn !== -1) {
    for (let row = 1; row <= data.length; row += 1) {
      worksheet[XLSX.utils.encode_cell({ r: row, c: hoursColumn })].z = '0.00';
    }
  }

  XLSX.utils.book_append_sheet(workbook, worksheet, 'Shifts');
  const from = format(dateRange.startDate, 'yyyy-MM-dd');
  const to = format(dateRange.endDate, 'yyyy-MM-dd');
  return { workbook, filename: `shifts_${from}_${to}.xlsx` };
};

export const downloadShiftExport = (options) => {
  const { workbook, filename } = createShiftExport(options);
  XLSX.writeFile(workbook, filename);
};
