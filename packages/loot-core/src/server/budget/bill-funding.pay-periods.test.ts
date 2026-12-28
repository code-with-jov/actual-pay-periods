import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import { createSchedule } from '#server/schedules/app';
import * as sheet from '#server/sheet';
import { loadRules } from '#server/transactions/transaction-rules';
import * as monthUtils from '#shared/months';
import {
  resetPayPeriodConfigForTesting,
  setPayPeriodConfig,
} from '#shared/pay-period-config';
import type { PayPeriodConfig } from '#shared/pay-periods';

import { getSheetValue, setBudget, setCategoryCarryover } from './actions';
import { createBudget } from './base';
import { applySingleCategoryTemplate } from './goal-template';

/**
 * How bills are funded across paychecks, from the note a person types to the
 * budgeted amount they see: real database, real spreadsheet, real template
 * parser. Only today's date is faked.
 *
 * Amounts are in cents, and the expected ones are worked out by hand from the
 * bills and paydays in the comments.
 */

vi.mock('#shared/months', async () => {
  const actualModule =
    await vi.importActual<typeof monthUtils>('#shared/months');
  return { ...actualModule, currentDay: vi.fn(actualModule.currentDay) };
});

// Both are paid on Fridays, Jan 2 2026 being one of the paydays.
const biweekly: PayPeriodConfig = {
  payFrequency: 'biweekly',
  startDate: '2026-01-02',
};
const weekly: PayPeriodConfig = {
  payFrequency: 'weekly',
  startDate: '2026-01-02',
};

type Bill = {
  name: string;
  amount: number;
  start: string;
  frequency: 'monthly' | 'yearly';
};

const rentOnThe1st: Bill = {
  name: 'Rent',
  amount: 120000,
  start: '2026-01-01',
  frequency: 'monthly',
};
const insuranceInMarch: Bill = {
  name: 'Insurance',
  amount: 52000,
  start: '2026-03-15',
  frequency: 'yearly',
};

beforeEach(async () => {
  await global.emptyDatabase()();
  await loadMappings();
  await loadRules();
});

afterEach(() => {
  vi.mocked(monthUtils.currentDay).mockReset();
  resetPayPeriodConfigForTesting();
});

/**
 * One category holding `bills`, with `note` as its template note, and a
 * budget for `count` pay periods from the one starting on `firstPayday`.
 * Today is `firstPayday`.
 */
async function setUpBudget({
  config,
  firstPayday,
  count,
  bills,
  note,
}: {
  config: PayPeriodConfig;
  firstPayday: string;
  count: number;
  bills: Bill[];
  note: string;
}) {
  setPayPeriodConfig(config);
  vi.mocked(monthUtils.currentDay).mockReturnValue(firstPayday);
  await sheet.loadSpreadsheet(db);

  const account = await db.insertAccount({ name: 'Checking' });
  await db.insertCategoryGroup({ id: 'expenses', name: 'Expenses' });
  await db.insertCategoryGroup({ id: 'income', name: 'Income', is_income: 1 });
  const category = await db.insertCategory({
    name: 'Bills',
    cat_group: 'expenses',
  });

  const scheduleIds = new Map<string, string>();
  for (const { name, amount, start, frequency } of bills) {
    const id = await createSchedule({
      schedule: { name },
      conditions: [
        { op: 'is', field: 'account', value: account },
        { op: 'is', field: 'amount', value: -amount },
        {
          op: 'is',
          field: 'date',
          value: {
            start,
            frequency,
            interval: 1,
            patterns: [],
            skipWeekend: false,
            weekendSolveMode: 'after',
            endMode: 'never',
          },
        },
      ],
    });
    scheduleIds.set(name, id);
  }
  await db.update('notes', { id: category, note });

  const first = monthUtils.budgetMonthFromDate(firstPayday);
  expect(monthUtils.budgetColumnDayRange(first).start).toBe(firstPayday);
  const periods = [first];
  while (periods.length < count) {
    periods.push(monthUtils.nextMonth(periods[periods.length - 1]));
  }
  const previous = monthUtils.prevMonth(first);
  await createBudget([previous, ...periods]);
  await sheet.waitOnSpreadsheet();

  const read = (period: string, cell: 'budget' | 'leftover') =>
    getSheetValue(monthUtils.sheetForMonth(period), `${cell}-${category}`);

  return {
    category,
    periods,
    previous,
    /** Overwrites the period's budget with its templates, as the UI does. */
    async applyTemplates(period: string) {
      const result = await applySingleCategoryTemplate({
        month: period,
        category,
      });
      expect(result.message).toBe('templates-applied');
      await sheet.waitOnSpreadsheet();
      return read(period, 'budget');
    },
    leftover: (period: string) => read(period, 'leftover'),
    async pay({ name, amount }: Bill, date: string) {
      await db.insertTransaction({
        account,
        category,
        amount: -amount,
        date,
        schedule: scheduleIds.get(name),
      });
      await sheet.waitOnSpreadsheet();
    },
  };
}

function setToday(period: string) {
  vi.mocked(monthUtils.currentDay).mockReturnValue(
    monthUtils.budgetColumnDayRange(period).start,
  );
}

/** The 1st of a month, if the period holds one. */
function rentDueIn(period: string) {
  const { start, end } = monthUtils.budgetColumnDayRange(period);
  return [start, end]
    .map(day => monthUtils.firstDayOfMonth(day))
    .find(day => day >= start && day <= end);
}

describe('biweekly amounts', () => {
  it('spreads monthly rent evenly, catching up first and then easing off', async () => {
    // $1,200 rent due on the 1st, starting on Dec 4 2026 with nothing saved.
    // Paychecks received by the time each rent is due, and what each one has
    // to set aside to cover every rent so far:
    //
    //   Jan 1:  3 paychecks for 1 rent  -> $400.00
    //   Feb 1:  5 for 2                 -> $480.00
    //   Mar 1:  7 for 3                 -> $514.29
    //   Apr 1:  9 for 4                 -> $533.33
    //   May 1: 11 for 5                 -> $545.45
    //   Jun 1: 13 for 6                 -> $553.85
    //   Jul 1: 15 for 7                 -> $560.00  <- the most demanding
    //   Aug 1: 18 for 8                 -> $533.33
    //
    // So it's $560 for 15 paychecks, which pay 7 rents and leave nothing.
    // Counting again from Jul 2 2027, the most demanding stretch of the next
    // five years is 100 paychecks for the 46 rents through May 1 2031: $552.
    const budget = await setUpBudget({
      config: biweekly,
      firstPayday: '2026-12-04',
      count: 18,
      bills: [rentOnThe1st],
      note: '#template schedule Rent',
    });

    const budgeted: number[] = [];
    const leftovers: number[] = [];
    let rentsPaid = 0;
    for (const period of budget.periods) {
      setToday(period);
      budgeted.push(await budget.applyTemplates(period));
      const due = rentDueIn(period);
      if (due) {
        await budget.pay(rentOnThe1st, due);
        rentsPaid++;
      }
      leftovers.push(await budget.leftover(period));
    }

    expect(rentsPaid).toBe(8);
    expect(budgeted).toEqual([
      ...new Array(15).fill(56000),
      ...new Array(3).fill(55200),
    ]);
    expect(leftovers[14]).toBe(0);
    // Every rent was covered when it was paid.
    expect(leftovers.every(leftover => leftover >= 0)).toBe(true);
  });
});

describe('money left over from the previous period', () => {
  // Feb 27 - Mar 12 2026, the period holding the Mar 1 rent.
  async function budgetRentWithLeftover(note: string, leftover: number) {
    const budget = await setUpBudget({
      config: biweekly,
      firstPayday: '2026-02-27',
      count: 1,
      bills: [rentOnThe1st],
      note,
    });
    if (leftover < 0) {
      // Overspending only reaches the next period when it's rolled over.
      await setCategoryCarryover({
        startMonth: budget.previous,
        category: budget.category,
        flag: true,
      });
    }
    await setBudget({
      category: budget.category,
      month: budget.previous,
      amount: leftover,
    });
    await sheet.waitOnSpreadsheet();
    expect(await budget.leftover(budget.previous)).toBe(leftover);

    const [period] = budget.periods;
    const budgeted = await budget.applyTemplates(period);
    await budget.pay(rentOnThe1st, '2026-03-01');
    return { budgeted, afterRent: await budget.leftover(period) };
  }

  // Upstream's rule, which the fork accepts: `full` never looks at the
  // balance. Before the schedule forecast, pay periods took a leftover
  // smaller than the bill off the amount.
  it.each([
    { label: 'part of the bill', leftover: 20000 },
    { label: 'more than the bill', leftover: 150000 },
    { label: 'rolled-over overspending', leftover: -20000 },
  ])(
    'a full bill is budgeted whole and leaves it alone: $label',
    async ({ leftover }) => {
      expect(
        await budgetRentWithLeftover('#template schedule full Rent', leftover),
      ).toEqual({ budgeted: 120000, afterRent: leftover });
    },
  );

  it('a spread bill uses it', async () => {
    // The $200 is money toward the $1,200 due now, so $1,000 is missing.
    expect(
      await budgetRentWithLeftover('#template schedule Rent', 20000),
    ).toEqual({ budgeted: 100000, afterRent: 0 });
  });
});

// $1,200 rent marked `full`, sharing a category with $520 insurance due on
// Mar 15 2027 that is spread. From Sep 25 2026 there are 13 paychecks to save
// the insurance over, $40 each; a period holding a 1st budgets the rent too.
const fullRentAndInsurance = {
  config: biweekly,
  firstPayday: '2026-09-25',
  count: 13,
  bills: [rentOnThe1st, insuranceInMarch],
  note: '#template schedule full Rent\n#template schedule Insurance',
};
const fullRentAndInsuranceBudgeted = [
  124000, // Sep 25, holds Oct 1
  4000, // Oct 9
  124000, // Oct 23, holds Nov 1
  4000, // Nov 6
  124000, // Nov 20, holds Dec 1
  4000, // Dec 4
  4000, // Dec 18
  124000, // Jan 1
  4000, // Jan 15
  124000, // Jan 29, holds Feb 1
  4000, // Feb 12
  124000, // Feb 26, holds Mar 1
  4000, // Mar 12, holds the insurance
];

describe('a full bill and a spread bill in one category', () => {
  it('budgets each its own way, and both are covered when due', async () => {
    const budget = await setUpBudget(fullRentAndInsurance);

    const budgeted: number[] = [];
    const leftovers: number[] = [];
    for (const period of budget.periods) {
      setToday(period);
      budgeted.push(await budget.applyTemplates(period));
      const due = rentDueIn(period);
      if (due) await budget.pay(rentOnThe1st, due);
      leftovers.push(await budget.leftover(period));
    }

    expect(budgeted).toEqual(fullRentAndInsuranceBudgeted);
    // The rent comes and goes; only insurance money builds up, $40 a time.
    expect(leftovers).toEqual(budgeted.map((_, i) => 4000 * (i + 1)));
    await budget.pay(insuranceInMarch, '2027-03-15');
    expect(await budget.leftover(budget.periods[12])).toBe(0);
  });

  // Only a payment linked to its schedule: an unlinked one is budgeted again,
  // a known upstream fault that is deliberately not asserted anywhere here.
  it('does not budget the full bill again once its linked payment posts', async () => {
    const budget = await setUpBudget(fullRentAndInsurance);
    const [period] = budget.periods;
    expect(await budget.applyTemplates(period)).toBe(124000);

    vi.mocked(monthUtils.currentDay).mockReturnValue('2026-10-02');
    await budget.pay(rentOnThe1st, '2026-10-01');

    expect(await budget.applyTemplates(period)).toBe(124000);
  });
});

describe('budgeting several periods ahead in one sitting', () => {
  // Today stays on the first payday and nothing is paid yet, so the rents due
  // along the way are still sitting in the balance. Taking that money for
  // spare would budget too little for the periods after them.
  async function budgetAhead(setup: Parameters<typeof setUpBudget>[0]) {
    const budget = await setUpBudget(setup);
    const budgeted: number[] = [];
    for (const period of budget.periods) {
      budgeted.push(await budget.applyTemplates(period));
    }
    return budgeted;
  }

  it('biweekly: spreads rent as if each period were budgeted on its payday', async () => {
    // The $560 of the first test, past the rents due Jan 1 and Feb 1.
    expect(
      await budgetAhead({
        config: biweekly,
        firstPayday: '2026-12-04',
        count: 7,
        bills: [rentOnThe1st],
        note: '#template schedule Rent',
      }),
    ).toEqual(new Array(7).fill(56000));
  });

  it('weekly: spreads rent as if each period were budgeted on its payday', async () => {
    // $1,300 rent from Oct 2 2026. The most demanding stretch is the 26
    // paychecks that have to cover the 6 rents through Apr 1 2027: $300.
    // These 14 periods run past the rents due Nov 1, Dec 1 and Jan 1.
    expect(
      await budgetAhead({
        config: weekly,
        firstPayday: '2026-10-02',
        count: 14,
        bills: [{ ...rentOnThe1st, amount: 130000 }],
        note: '#template schedule Rent',
      }),
    ).toEqual(new Array(14).fill(30000));
  });

  it('keeps unpaid full rent apart from the insurance being saved', async () => {
    expect(await budgetAhead(fullRentAndInsurance)).toEqual(
      fullRentAndInsuranceBudgeted,
    );
  });
});
