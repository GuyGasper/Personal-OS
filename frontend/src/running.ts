export type MileageDay = { date: Date; miles: number; total: number };
export type MileageRange = { startDate: string; endDate: string };
export type MileageWeek = { first: number; last: number; miles: number; daysRun: number };
export type MileageView = 'weekly' | 'cumulative';
export const DEFAULT_MILEAGE_DAYS = 90;
const METERS_PER_MILE = 1609.344;
const MAX_DAYS = 36_600;

export function mileageDateValue(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function recentMileageRange(count: number, now = new Date()): MileageRange {
  const start = new Date(now);
  start.setDate(start.getDate() + 1 - count);
  return { startDate: mileageDateValue(start), endDate: mileageDateValue(now) };
}

export function parseMileageDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

function dayCount(start: Date, end: Date): number {
  return (Date.UTC(end.getFullYear(), end.getMonth(), end.getDate())
    - Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86_400_000 + 1;
}

export function mileageRangeError(range: MileageRange): string | null {
  if (!range.startDate || !range.endDate) return 'Choose both a start and end date.';
  const start = parseMileageDate(range.startDate);
  const end = parseMileageDate(range.endDate);
  if (!start || !end) return 'Enter valid start and end dates.';
  const count = dayCount(start, end);
  if (count < 1) return 'Start date must be on or before end date.';
  if (range.endDate > mileageDateValue(new Date())) return 'End date cannot be in the future.';
  if (count > MAX_DAYS) return 'Choose a date range of 36,600 days or fewer.';
  return null;
}

export async function loadRunningMileage(signal: AbortSignal, range: MileageRange): Promise<MileageDay[]> {
  const query = new URLSearchParams({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...range });
  const response = await fetch(`/api/running/mileage?${query}`, {
    signal, cache: 'no-store', headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error('Your mileage could not be loaded. Please try again.');
  const data: unknown = await response.json();
  const invalid = () => new Error('The running data response was not recognized.');
  if (!data || typeof data !== 'object') throw invalid();
  const mileage = data as Record<string, unknown>;
  const start = parseMileageDate(mileage.startDate);
  const end = parseMileageDate(mileage.endDate);
  if (!start || !end || mileage.startDate !== range.startDate || mileage.endDate !== range.endDate
    || !Array.isArray(mileage.days)) throw invalid();
  const count = dayCount(start, end);
  if (count < 1 || count > MAX_DAYS || mileage.days.length !== count) throw invalid();
  let total = 0;
  const days = mileage.days.map((value: unknown, index: number): MileageDay => {
    if (!value || typeof value !== 'object') throw invalid();
    const item = value as Record<string, unknown>;
    const date = parseMileageDate(item.date);
    const expected = new Date(start);
    expected.setDate(expected.getDate() + index);
    if (!date || date.getTime() !== expected.getTime() || typeof item.distanceMeters !== 'number'
      || !Number.isFinite(item.distanceMeters) || item.distanceMeters < 0) throw invalid();
    const miles = item.distanceMeters / METERS_PER_MILE;
    total += miles;
    if (!Number.isFinite(total)) throw invalid();
    return { date, miles, total };
  });
  return days;
}

export function summarizeMileage(days: MileageDay[]) {
  const total = days.at(-1)?.total ?? 0;
  const weeks: MileageWeek[] = [];
  let daysRun = 0;
  days.forEach(({ date, miles }, index) => {
    if (index === 0 || date.getDay() === 1) weeks.push({ first: index, last: index, miles: 0, daysRun: 0 });
    const week = weeks[weeks.length - 1];
    const ran = miles > 0 ? 1 : 0;
    week.last = index;
    week.miles += miles;
    week.daysRun += ran;
    daysRun += ran;
  });
  return { total, daysRun, average: days.length >= 7 ? total * (7 / days.length) : null, weeks };
}
