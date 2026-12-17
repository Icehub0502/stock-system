import { averagePerOpenDay, todayYmd } from './dashFormat';

// Bar colours by how a day stands against the average per open day (checked for colour-blind readers)
export const REVENUE_LEVELS = [
  { from: 0, label: 'ยังไม่ถึงค่าเฉลี่ย', color: '#f59e0b' },
  { from: 1, label: 'ถึงค่าเฉลี่ยแล้ว', color: '#257de0' },
];
export const BILL_LEVELS = [
  { from: 0, label: 'ตกมาก (ไม่ถึง 70%)', color: '#b91c1c' },
  { from: 0.7, label: 'ต่ำกว่าเฉลี่ย', color: '#f59e0b' },
  { from: 1, label: 'ถึงค่าเฉลี่ย', color: '#257de0' },
  { from: 1.3, label: 'ดีมาก (130% ขึ้นไป)', color: '#047857' },
];
export const compareWithAverage = (rows, key, levels) => ({
  key, levels, today: todayYmd(), average: averagePerOpenDay(rows, key),
});
