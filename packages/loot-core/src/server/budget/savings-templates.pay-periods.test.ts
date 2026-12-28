import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import * as sheet from '#server/sheet';
import { loadRules } from '#server/transactions/transaction-rules';
import * as monthUtils from '#shared/months';
import {
  resetPayPeriodConfigForTesting,
  setPayPeriodConfig,
} from '#shared/pay-period-config';
import type { PayPeriodConfig } from '#shared/pay-periods';

import { getSheetValue, setBudget } from './actions';
import { createBudget } from './base';
import { applySingleCategoryTemplate } from './goal-template';

/**
 * Weekly averages and savings goals across paychecks, from the note a person
 * types to the budgeted amount they see: real database, real spreadsheet,
 * real template parser.
 *
 * Amounts are in cents, and the expected ones are worked out by hand from the
 * dates in the comments. Today is Jan 1 2017, the fixed date of the test
 * environment.
 */

// Both start on Fridays, Jan 1 2016 being the first.
const biweekly: PayPeriodConfig = {
  payFrequency: 'biweekly',
  startDate: '2016-01-01',
};
const weekly: PayPeriodConfig = {
  payFrequency: 'weekly',
  startDate: '2016-01-01',
};

beforeEach(async () => {
  await global.emptyDatabase()();
  await loadMappings();
  await loadRules();
});

afterEach(() => {
  resetPayPeriodConfigForTesting();
});

type Spending = { from: string; to: string; amount: number };

/**
 * One category with `note` as its template note, `saved` left over from the
 * period before, and `spending` once a week from its first day.
 */
async function setUpBudget({
  config,
  firstDay,
  count = 1,
  note,
  saved = 0,
  spending = [],
}: {
  config: PayPeriodConfig;
  firstDay: string;
  count?: number;
  note: string;
  saved?: number;
  spending?: Spending[];
}) {
  setPayPeriodConfig(config);
  await sheet.loadSpreadsheet(db);

  const account = await db.insertAccount({ name: 'Checking' });
  await db.insertCategoryGroup({ id: 'expenses', name: 'Expenses' });
  await db.insertCategoryGroup({ id: 'income', name: 'Income', is_income: 1 });
  const category = await db.insertCategory({
    name: 'Savings',
    cat_group: 'expenses',
  });
  for (const { from, to, amount } of spending) {
    for (let date = from; date <= to; date = monthUtils.addDays(date, 7)) {
      await db.insertTransaction({ account, category, amount: -amount, date });
    }
  }
  await db.update('notes', { id: category, note });

  const first = monthUtils.budgetMonthFromDate(firstDay);
  expect(monthUtils.budgetColumnDayRange(first).start).toBe(firstDay);
  const periods = [first];
  while (periods.length < count) {
    periods.push(monthUtils.nextMonth(periods[periods.length - 1]));
  }
  const previous = monthUtils.prevMonth(first);
  await createBudget([previous, ...periods]);
  await sheet.waitOnSpreadsheet();
  if (saved !== 0) {
    await setBudget({ category, month: previous, amount: saved });
    await sheet.waitOnSpreadsheet();
  }

  const read = (period: string, cell: 'budget' | 'leftover') =>
    getSheetValue(monthUtils.sheetForMonth(period), `${cell}-${category}`);

  /** Applies the templates to each period in turn, as the UI does. */
  async function applyTemplates() {
    const budgeted: number[] = [];
    for (const period of periods) {
      const result = await applySingleCategoryTemplate({
        month: period,
        category,
      });
      expect(result.message).toBe('templates-applied');
      await sheet.waitOnSpreadsheet();
      budgeted.push(await read(period, 'budget'));
    }
    return budgeted;
  }

  return {
    applyTemplates,
    finalLeftover: () => read(periods[periods.length - 1], 'leftover'),
  };
}

describe('weekly averages', () => {
  // $100 every Saturday.
  const everySaturday = [
    { from: '2016-07-02', to: '2016-12-31', amount: 10000 },
  ];

  it('budgets two weeks of spending in a biweekly period', async () => {
    // Four periods from Oct 7 to Dec 1, each holding two Saturdays. The
    // calendar months they fall in have four or five.
    const { applyTemplates } = await setUpBudget({
      config: biweekly,
      firstDay: '2016-10-07',
      count: 4,
      note: '#template average 8 weeks on saturday',
      spending: everySaturday,
    });

    expect(await applyTemplates()).toEqual([20000, 20000, 20000, 20000]);
  });

  it('budgets one week of spending in a weekly period', async () => {
    const { applyTemplates } = await setUpBudget({
      config: weekly,
      firstDay: '2016-10-07',
      count: 4,
      note: '#template average 8 weeks on saturday',
      spending: everySaturday,
    });

    expect(await applyTemplates()).toEqual([10000, 10000, 10000, 10000]);
  });

  it('counts a weekday on the first or last day of the period', async () => {
    // Oct 7 to Oct 20 runs from a Friday to a Thursday.
    for (const weekday of ['friday', 'thursday']) {
      await global.emptyDatabase()();
      await loadMappings();
      const { applyTemplates } = await setUpBudget({
        config: biweekly,
        firstDay: '2016-10-07',
        note: `#template average 8 weeks on ${weekday}`,
        spending: everySaturday,
      });

      expect(await applyTemplates()).toEqual([20000]);
    }
  });

  it('averages the weeks just before the period, not before its month', async () => {
    // Spending doubles in October. The two weeks before Oct 21 hold $200 on
    // Oct 8 and Oct 15; the two before October hold only $100 each.
    const { applyTemplates } = await setUpBudget({
      config: biweekly,
      firstDay: '2016-10-21',
      note: '#template average 2 weeks on saturday',
      spending: [
        { from: '2016-07-02', to: '2016-09-24', amount: 10000 },
        { from: '2016-10-01', to: '2016-12-31', amount: 20000 },
      ],
    });

    // $200 for each of Oct 22 and Oct 29.
    expect(await applyTemplates()).toEqual([40000]);
  });

  it('averages up to yesterday for a period that has not started', async () => {
    // Today is Jan 1, so the last two full weeks are Dec 18 to Dec 31. The
    // two weeks before the period itself would hold one Saturday of spending.
    const { applyTemplates } = await setUpBudget({
      config: biweekly,
      firstDay: '2017-01-13',
      note: '#template average 2 weeks on saturday',
      spending: everySaturday,
    });

    expect(await applyTemplates()).toEqual([20000]);
  });
});

describe('savings goals', () => {
  it.each([
    { name: 'biweekly', config: biweekly },
    { name: 'weekly', config: weekly },
  ])(
    'leaves money saved beyond a goal in the category ($name)',
    async ({ config }) => {
      const { applyTemplates, finalLeftover } = await setUpBudget({
        config,
        firstDay: '2016-11-18',
        count: 3,
        note: '#template 600 by 2016-12',
        saved: 100000,
      });

      expect(await applyTemplates()).toEqual([0, 0, 0]);
      expect(await finalLeftover()).toBe(100000);
    },
  );

  it('does not take an overfunded goal out of another template', async () => {
    const { applyTemplates, finalLeftover } = await setUpBudget({
      config: biweekly,
      firstDay: '2016-11-18',
      note: '#template 50\n#template 600 by 2016-12',
      saved: 100000,
    });

    expect(await applyTemplates()).toEqual([5000]);
    expect(await finalLeftover()).toBe(105000);
  });

  it('still splits what an underfunded goal is missing', async () => {
    // Three paychecks hold the rest of December: Dec 2, Dec 16 and Dec 30.
    // $600 less the $300 saved leaves $100 from each.
    const { applyTemplates, finalLeftover } = await setUpBudget({
      config: biweekly,
      firstDay: '2016-12-02',
      count: 3,
      note: '#template 600 by 2016-12',
      saved: 30000,
    });

    expect(await applyTemplates()).toEqual([10000, 10000, 10000]);
    expect(await finalLeftover()).toBe(60000);
  });
});
