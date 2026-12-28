import { afterEach, describe, expect, it } from 'vitest';

import * as monthUtils from '#shared/months';
import {
  resetPayPeriodConfigForTesting,
  setPayPeriodConfig,
} from '#shared/pay-period-config';
import { generatePayPeriods } from '#shared/pay-periods';
import type { PayPeriodConfig } from '#shared/pay-periods';

import { budgetColumnFrame } from './budget-columns';

// The forecast window upstream's schedule forecast uses.
const FORECAST_MONTHS = 60;

// Upstream's month index of a day, copied verbatim from the schedule
// forecast: the calendar frame has to agree with it everywhere in the
// window.
function upstreamMonthsBetween(month: string, day: string) {
  return (
    (Number(day.slice(0, 4)) - Number(month.slice(0, 4))) * 12 +
    Number(day.slice(5, 7)) -
    Number(month.slice(5, 7))
  );
}

afterEach(() => {
  resetPayPeriodConfigForTesting();
});

describe('budgetColumnFrame for calendar months', () => {
  // Budget months as the forecast receives them: a month ID, or a day
  // (some callers pass the first day of the month).
  it.each(['2024-01', '2023-11', '2024-02-01', '2017-01'])(
    "reproduces upstream's window expressions for %s",
    column => {
      const frame = budgetColumnFrame(column, FORECAST_MONTHS);

      expect(frame.length).toBe(FORECAST_MONTHS);
      // windowStart, budgetMonthEnd and windowEnd, as upstream writes them.
      expect(frame.starts[0]).toBe(monthUtils.firstDayOfMonth(column));
      expect(frame.starts[1]).toBe(
        monthUtils.firstDayOfMonth(monthUtils.addMonths(column, 1)),
      );
      expect(frame.starts[frame.length]).toBe(
        `${monthUtils.addMonths(column, FORECAST_MONTHS)}-01`,
      );
      // catchUpEndDay, for every catch-up length.
      for (let months = 1; months <= FORECAST_MONTHS; months++) {
        expect(frame.starts[months]).toBe(
          monthUtils.firstDayOfMonth(monthUtils.addMonths(column, months)),
        );
      }
      expect(frame.monthsPerColumn).toBe(1);
    },
  );

  it("indexes every day of the window like upstream's monthsBetween", () => {
    const column = '2024-01';
    const frame = budgetColumnFrame(column, FORECAST_MONTHS);
    const windowEnd = frame.starts[frame.length];
    for (
      let day = frame.starts[0];
      day < windowEnd;
      day = monthUtils.addDays(day, 1)
    ) {
      expect(frame.indexOf(day)).toBe(upstreamMonthsBetween(column, day));
    }
  });

  it('puts days outside the window outside the forecast bounds', () => {
    const frame = budgetColumnFrame('2024-01', FORECAST_MONTHS);
    expect(frame.indexOf('2023-12-31')).toBe(-1);
    expect(frame.indexOf('2019-06-15')).toBe(-1);
    expect(frame.indexOf('2029-01-01')).toBe(FORECAST_MONTHS);
    expect(frame.indexOf('2035-06-15')).toBe(FORECAST_MONTHS);
  });

  it("finds a day's column start like upstream's firstDayOfMonth", () => {
    const frame = budgetColumnFrame('2024-06', FORECAST_MONTHS);
    for (const day of ['2017-01-01', '2024-02-29', '2024-09-15']) {
      expect(frame.columnStartOf(day)).toBe(monthUtils.firstDayOfMonth(day));
    }
  });

  it('leaves per-month rates untouched', () => {
    const frame = budgetColumnFrame('2024-06', FORECAST_MONTHS);
    for (const rate of [0, 1, (1000 * 365.25) / 7 / 12, 10000.000000000002]) {
      expect(frame.perColumnRate(rate)).toBe(rate);
    }
  });
});

describe('budgetColumnFrame for pay periods', () => {
  function setConfig(config: PayPeriodConfig) {
    setPayPeriodConfig(config);
  }

  it('matches the calendar frame for monthly pay anchored on the 1st', () => {
    const calendar = budgetColumnFrame('2024-03', FORECAST_MONTHS);
    setConfig({ payFrequency: 'monthly', startDate: '2024-01-01' });
    // '2024-15' is the third period of 2024: March.
    const periods = budgetColumnFrame('2024-15', FORECAST_MONTHS);

    expect(periods.starts).toEqual(calendar.starts);
    expect(periods.length).toBe(calendar.length);
    expect(periods.monthsPerColumn).toBe(1);
    for (const day of [
      '2024-02-29',
      '2024-03-01',
      '2026-07-31',
      '2029-03-01',
    ]) {
      expect(periods.indexOf(day)).toBe(calendar.indexOf(day));
    }
  });

  it('covers the horizon in time, not in columns, for weekly pay', () => {
    setConfig({ payFrequency: 'weekly', startDate: '2024-01-01' });
    const frame = budgetColumnFrame('2024-13', FORECAST_MONTHS);

    expect(frame.starts[0]).toBe('2024-01-01');
    // 60 months is about 261 weeks, not 60 of them.
    expect(frame.length).toBe(261);
    const horizon = monthUtils.addMonthsToDay('2024-01-01', FORECAST_MONTHS);
    expect(frame.starts[frame.length - 1] < horizon).toBe(true);
    expect(frame.starts[frame.length] >= horizon).toBe(true);
    for (let i = 1; i <= frame.length; i++) {
      expect(
        monthUtils.differenceInCalendarDays(
          frame.starts[i],
          frame.starts[i - 1],
        ),
      ).toBe(7);
    }
    expect(frame.monthsPerColumn).toBeCloseTo((7 * 12) / 365.25, 12);
  });

  it('indexes each day into the pay period that owns it', () => {
    setConfig({ payFrequency: 'biweekly', startDate: '2024-01-01' });
    const column = '2024-20';
    const frame = budgetColumnFrame(column, FORECAST_MONTHS);
    const windowEnd = frame.starts[frame.length];
    for (
      let day = frame.starts[0];
      day < windowEnd;
      day = monthUtils.addDays(day, 3)
    ) {
      expect(frame.indexOf(day)).toBe(
        monthUtils.budgetColumnDistance(
          column,
          monthUtils.budgetMonthFromDate(day),
        ),
      );
    }
    expect(frame.indexOf(monthUtils.addDays(frame.starts[0], -1))).toBe(-1);
    expect(frame.indexOf(windowEnd)).toBe(frame.length);
  });

  it('puts both boundary days of a period in that period', () => {
    setConfig({ payFrequency: 'weekly', startDate: '2024-01-01' });
    const frame = budgetColumnFrame('2024-13', FORECAST_MONTHS);
    // '2024-15' is Jan 15-21.
    expect(frame.indexOf('2024-01-14')).toBe(1);
    expect(frame.indexOf('2024-01-15')).toBe(2);
    expect(frame.indexOf('2024-01-21')).toBe(2);
    expect(frame.indexOf('2024-01-22')).toBe(3);
  });

  it('runs through a period that crosses the year boundary', () => {
    const config: PayPeriodConfig = {
      payFrequency: 'biweekly',
      startDate: '2024-01-01',
    };
    setConfig(config);
    const periods2024 = generatePayPeriods(2024, config);
    const crossing = periods2024[periods2024.length - 1];
    // Dec 30 2024 - Jan 12 2025.
    expect(crossing).toEqual({
      monthId: '2024-39',
      startDate: '2024-12-30',
      endDate: '2025-01-12',
    });

    const fromCrossing = budgetColumnFrame(crossing.monthId, 12);
    expect(fromCrossing.starts.slice(0, 3)).toEqual([
      '2024-12-30',
      '2025-01-13',
      '2025-01-27',
    ]);
    expect(fromCrossing.indexOf('2025-01-12')).toBe(0);

    const before = budgetColumnFrame('2024-38', 12);
    expect(before.starts.slice(0, 3)).toEqual([
      '2024-12-16',
      '2024-12-30',
      '2025-01-13',
    ]);
    expect(before.indexOf('2025-01-01')).toBe(1);
    expect(before.indexOf('2025-01-13')).toBe(2);
    expect(before.columnStartOf('2025-01-01')).toBe('2024-12-30');
  });

  it("finds a day's column start outside the window", () => {
    setConfig({ payFrequency: 'weekly', startDate: '2024-01-01' });
    const frame = budgetColumnFrame('2024-30', FORECAST_MONTHS);
    // 2017-01-01 is a Sunday; the Monday lattice puts it in the week
    // starting Dec 26 2016.
    expect(frame.columnStartOf('2017-01-01')).toBe('2016-12-26');
    expect(frame.columnStartOf('2024-01-21')).toBe('2024-01-15');
  });

  it('turns a weekly rate into exactly one occurrence per weekly column', () => {
    setConfig({ payFrequency: 'weekly', startDate: '2024-01-01' });
    const frame = budgetColumnFrame('2024-13', FORECAST_MONTHS);
    for (const amount of [1, 999, 10000, 12345, 199999]) {
      // getMonthlyRate's weekly rate.
      const monthlyRate = (amount * 365.25) / 7 / 12;
      expect(Math.ceil(frame.perColumnRate(monthlyRate))).toBe(amount);
    }
  });

  it('fails loudly for a pay period with no active config', () => {
    expect(() => budgetColumnFrame('2024-13', FORECAST_MONTHS)).toThrow(
      /no pay period configuration is active/,
    );
  });
});
