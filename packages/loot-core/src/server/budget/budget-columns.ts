import * as monthUtils from '#shared/months';
import { getPayPeriodConfig } from '#shared/pay-period-config';
import { generatePayPeriods, isPayPeriod } from '#shared/pay-periods';
import type { PayFrequency } from '#shared/pay-periods';

const DAYS_PER_YEAR = 365.25;

// Days in one budget column of each pay cadence. A monthly pay period is
// a calendar month long, just shifted, so it counts as exactly one month.
const DAYS_PER_COLUMN: Record<PayFrequency, number | null> = {
  weekly: 7,
  biweekly: 14,
  monthly: null,
};

/**
 * The budget columns a forecast runs over, starting at the column being
 * budgeted: calendar months, or pay periods while they are active.
 *
 * The schedule forecast buckets days into columns and spreads per-month
 * rates over them. Both are calendar arithmetic in upstream Actual; this
 * frame is the one place that knows a column may be a pay period. For a
 * calendar month it reproduces upstream's expressions exactly, so the
 * forecast is unchanged while pay periods are off.
 */
export type BudgetColumnFrame = {
  /**
   * The first day of each column in the window, then the day the window
   * ends (exclusive): `length + 1` entries. `starts[1]` is where the
   * budgeted column ends.
   */
  starts: string[];
  /** The number of columns in the window. */
  length: number;
  /**
   * The column holding `day`, as an index into the window: -1 before it,
   * `length` from its end on.
   */
  indexOf: (day: string) => number;
  /** The first day of the column holding `day`, in or out of the window. */
  columnStartOf: (day: string) => string;
  /** How many calendar months one column lasts, on average. */
  monthsPerColumn: number;
  /**
   * A per-month rate converted to a per-column one. Pay period rates are
   * rounded to a millionth of a cent, so a weekly bill in weekly columns
   * comes out at its exact amount rather than a float hair above it,
   * which the forecast would round up a whole cent.
   */
  perColumnRate: (monthlyRate: number) => number;
};

/**
 * The column frame for `column` (a calendar month or a pay period ID),
 * covering `horizonMonths` calendar months of time. With pay periods the
 * window is whole columns, so it can end up to one column past the
 * horizon.
 */
export function budgetColumnFrame(
  column: string,
  horizonMonths: number,
): BudgetColumnFrame {
  const config = isPayPeriod(column) ? getPayPeriodConfig() : null;
  if (!config) {
    if (isPayPeriod(column)) {
      // Throws the months module's own "no pay period config" error.
      monthUtils.budgetColumnDayRange(column);
    }
    // Upstream writes these as `${addMonths(column, i)}-01`; the same day.
    const starts = [monthUtils.firstDayOfMonth(column)];
    for (let i = 1; i <= horizonMonths; i++) {
      starts.push(monthUtils.firstDayOfMonth(monthUtils.addMonths(column, i)));
    }
    return makeFrame(starts, day => monthUtils.firstDayOfMonth(day), 1);
  }

  const { start } = monthUtils.budgetColumnDayRange(column);
  const horizon = monthUtils.addMonthsToDay(start, horizonMonths);
  const starts: string[] = [];
  // Periods are listed under the year they start in, so a year-crossing
  // period belongs to the earlier year and nothing is listed twice.
  for (
    let year = Number(column.slice(0, 4));
    starts.length === 0 || starts[starts.length - 1] < horizon;
    year++
  ) {
    for (const period of generatePayPeriods(year, config)) {
      if (period.startDate < start) continue;
      starts.push(period.startDate);
      if (period.startDate >= horizon) break;
    }
  }
  const daysPerColumn = DAYS_PER_COLUMN[config.payFrequency];
  return makeFrame(
    starts,
    day =>
      monthUtils.budgetColumnDayRange(monthUtils.budgetMonthFromDate(day))
        .start,
    daysPerColumn == null ? 1 : (daysPerColumn * 12) / DAYS_PER_YEAR,
    rate => Math.round(rate * 1e6) / 1e6,
  );
}

function makeFrame(
  starts: string[],
  columnStartOf: (day: string) => string,
  monthsPerColumn: number,
  roundRate: (rate: number) => number = rate => rate,
): BudgetColumnFrame {
  return {
    starts,
    length: starts.length - 1,
    indexOf: day => lastIndexAtOrBefore(starts, day),
    columnStartOf,
    monthsPerColumn,
    perColumnRate: monthlyRate =>
      monthsPerColumn === 1
        ? monthlyRate
        : roundRate(monthlyRate * monthsPerColumn),
  };
}

// Index of the last day in ascending `days` that is not after `day`; -1
// when every one is.
function lastIndexAtOrBefore(days: string[], day: string) {
  let low = 0;
  let high = days.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (days[mid] <= day) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}
