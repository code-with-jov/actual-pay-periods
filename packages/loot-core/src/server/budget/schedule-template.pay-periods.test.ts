import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { aqlQuery } from '#server/aql';
import * as db from '#server/db';
import { Rule } from '#server/rules';
import { getRuleForSchedule } from '#server/schedules/app';
import * as monthUtils from '#shared/months';
import {
  resetPayPeriodConfigForTesting,
  setPayPeriodConfig,
} from '#shared/pay-period-config';
import { generatePayPeriods } from '#shared/pay-periods';
import type { PayPeriodConfig } from '#shared/pay-periods';
import type { q } from '#shared/query';
import type { CategoryEntity } from '#types/models';
import type { ScheduleTemplate } from '#types/models/templates';

import { isTrackingBudget } from './actions';
import {
  buildMonthlyOutflow,
  createScheduleList,
  runSchedule,
  runScheduleForecast,
} from './schedule-template';

vi.mock('#server/db');
vi.mock('#server/aql');
vi.mock('./actions');
// currentDay() is pinned to 2017-01-01 under test; the equivalence matrix
// pins its own "today" per case.
vi.mock('#shared/months', async () => {
  const actualModule =
    await vi.importActual<typeof monthUtils>('#shared/months');
  return { ...actualModule, currentDay: vi.fn(actualModule.currentDay) };
});
vi.mock('#server/schedules/app', async () => {
  const actualModule = await vi.importActual('#server/schedules/app');
  return {
    ...actualModule,
    getRuleForSchedule: vi.fn(),
  };
});

// Weekly periods anchored on 2024-01-01, so January 2024 is covered by
// four whole periods: Jan 1-7 ('2024-13'), Jan 8-14, Jan 15-21 and
// Jan 22-28. A monthly bill lands in exactly one of them.
const weeklyConfig: PayPeriodConfig = {
  payFrequency: 'weekly',
  startDate: '2024-01-01',
};

const periods2024 = generatePayPeriods(2024, weeklyConfig);

function periodContaining(day: string): string {
  const period = periods2024.find(p => day >= p.startDate && day <= p.endDate);
  if (!period) {
    throw new Error(`No 2024 pay period contains ${day}`);
  }
  return period.monthId;
}

const defaultCategory = { id: '1', name: 'Test Category' } as CategoryEntity;

const templateLines = [
  {
    type: 'schedule',
    name: 'Test Schedule',
    priority: 0,
    directive: 'template',
  } as const,
];

function mockSingleSchedule({
  start,
  amount,
  frequency,
  interval = 1,
}: {
  start: string;
  amount: number;
  frequency: 'monthly' | 'yearly' | 'weekly' | 'daily';
  interval?: number;
}) {
  vi.mocked(db.first).mockResolvedValue({ id: 1, completed: 0 });
  vi.mocked(getRuleForSchedule).mockResolvedValue(
    new Rule({
      id: 'r',
      stage: 'pre',
      conditionsOp: 'and',
      conditions: [
        {
          op: 'is',
          field: 'date',
          value: {
            start,
            interval,
            frequency,
            patterns: [],
            skipWeekend: false,
            weekendSolveMode: 'before',
            endMode: 'never',
            endOccurrences: 1,
            endDate: '2099-01-01',
          },
          type: 'date',
        },
        { op: 'is', field: 'amount', value: amount, type: 'number' },
      ],
      actions: [],
    }),
  );
  vi.mocked(isTrackingBudget).mockReturnValue(false);
}

function budgetColumn(month: string) {
  return runSchedule(templateLines, month, 0, 0, 0, 0, [], defaultCategory);
}

describe('runSchedule with pay periods', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.getAccounts).mockResolvedValue([]);
    setPayPeriodConfig(weeklyConfig);
  });

  afterEach(() => {
    resetPayPeriodConfigForTesting();
  });

  it('funds a monthly schedule once across the pay periods of a calendar month', async () => {
    mockSingleSchedule({
      start: '2024-01-15',
      amount: -10000,
      frequency: 'monthly',
    });

    const januaryPeriods = ['2024-13', '2024-14', '2024-15', '2024-16'];
    const budgeted: number[] = [];
    for (const period of januaryPeriods) {
      const result = await budgetColumn(period);
      expect(result.errors).toHaveLength(0);
      budgeted.push(result.to_budget);
    }

    // The period containing the 15th funds the whole bill; the other
    // periods of the same calendar month fund nothing. Counting calendar
    // months instead of budget columns made every period look like the due
    // one and budget the full amount (~4x over-funding).
    expect(periodContaining('2024-01-15')).toBe('2024-15');
    expect(budgeted).toEqual([0, 0, 10000, 0]);
    expect(budgeted.reduce((total, value) => total + value, 0)).toBe(10000);
  });

  it('funds a weekly schedule once per weekly pay period', async () => {
    mockSingleSchedule({
      start: '2024-01-01',
      amount: -10000,
      frequency: 'weekly',
    });

    // One occurrence per period — not every occurrence of the calendar
    // month (or, as the mixed-unit comparison used to do, of the year).
    for (const period of ['2024-13', '2024-14', '2024-15']) {
      const result = await budgetColumn(period);
      expect(result.errors).toHaveLength(0);
      expect(result.to_budget).toBe(10000);
    }
  });

  it('spreads a sinking schedule across the budget columns until it is due', async () => {
    mockSingleSchedule({
      start: '2024-12-15',
      amount: -60000,
      frequency: 'yearly',
    });

    const dueColumn = periodContaining('2024-12-15');
    const columnsUntilDue =
      monthUtils.rangeInclusive('2024-13', dueColumn).length - 1;
    expect(columnsUntilDue).toBeGreaterThan(12);

    const result = await budgetColumn('2024-13');
    expect(result.errors).toHaveLength(0);
    expect(result.to_budget).toBe(Math.round(60000 / (columnsUntilDue + 1)));
  });

  it('spreads a full sinking fund over the columns of the year, not 12 months', async () => {
    // A yearly $1,200 schedule whose sinking fund is already full: the
    // engine keeps contributing the steady-state base amount. That base is
    // consumed once per budget column, so it has to be the target divided
    // by the ~52 weekly columns of the recurrence interval — dividing by 12
    // calendar months while adding it every column funded ~$5,200/yr.
    mockSingleSchedule({
      start: '2024-06-15',
      amount: -120000,
      frequency: 'yearly',
    });

    const result = await runSchedule(
      templateLines,
      '2024-13',
      120000, // balance already covers the full target
      0,
      0,
      0,
      [],
      defaultCategory,
    );
    expect(result.errors).toHaveLength(0);
    // Jan 1 + 12 months lands in '2024-65' (the Dec 30 - Jan 5 week): 52
    // columns → $1,200 / 52 ≈ $23.08 per column.
    expect(result.to_budget).toBe(2308);
  });

  it('reports a schedule whose next occurrence is in an earlier period as past', async () => {
    vi.mocked(db.first).mockResolvedValue({ id: 1, completed: 0 });
    vi.mocked(getRuleForSchedule).mockResolvedValue(
      new Rule({
        id: 'r',
        stage: 'pre',
        conditionsOp: 'and',
        conditions: [
          { op: 'is', field: 'date', value: '2024-01-02', type: 'date' },
          { op: 'is', field: 'amount', value: -10000, type: 'number' },
        ],
        actions: [],
      }),
    );
    vi.mocked(isTrackingBudget).mockReturnValue(false);

    // Jan 2 is in '2024-13', one period before the column being budgeted.
    const result = await budgetColumn('2024-14');
    expect(result.errors).toContainEqual(
      expect.stringMatching(/is in the Past/),
    );
    expect(result.to_budget).toBe(0);
  });
});

describe('runSchedule without pay periods', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.getAccounts).mockResolvedValue([]);
    resetPayPeriodConfigForTesting();
  });

  it('keeps funding a monthly schedule in full every calendar month', async () => {
    mockSingleSchedule({
      start: '2024-01-15',
      amount: -10000,
      frequency: 'monthly',
    });

    for (const month of ['2024-01', '2024-02', '2024-03']) {
      const result = await budgetColumn(month);
      expect(result.errors).toHaveLength(0);
      expect(result.to_budget).toBe(10000);
    }
  });

  it('keeps spreading a yearly schedule across the calendar months until due', async () => {
    mockSingleSchedule({
      start: '2024-12-15',
      amount: -60000,
      frequency: 'yearly',
    });

    // 11 months until December, so the contribution is target / 12.
    const result = await budgetColumn('2024-01-01');
    expect(result.errors).toHaveLength(0);
    expect(result.to_budget).toBe(5000);
  });

  it('keeps budgeting every daily occurrence of the calendar month', async () => {
    mockSingleSchedule({
      start: '2024-01-01',
      amount: -100,
      frequency: 'daily',
    });

    const result = await budgetColumn('2024-01-01');
    expect(result.to_budget).toBe(3100); // 31 days × $1
  });
});

type Recurrence = {
  start: string;
  frequency: 'monthly' | 'yearly' | 'weekly' | 'daily';
  interval?: number;
};

type ScheduleSpec = {
  // A recurrence, or a single date.
  date: Recurrence | string;
  amount: number;
  completed?: number;
  // The stored next_date, as the 'yyyy-MM-dd' day it represents.
  nextDate?: string;
  full?: boolean;
};

function ruleFor(id: number, spec: ScheduleSpec): Rule {
  const dateValue =
    typeof spec.date === 'string'
      ? spec.date
      : {
          start: spec.date.start,
          interval: spec.date.interval ?? 1,
          frequency: spec.date.frequency,
          patterns: [],
          skipWeekend: false,
          weekendSolveMode: 'before',
          endMode: 'never',
          endOccurrences: 1,
          endDate: '2099-01-01',
        };
  return new Rule({
    id: `r${id}`,
    stage: 'pre',
    conditionsOp: 'and',
    conditions: [
      { op: 'is', field: 'date', value: dateValue, type: 'date' },
      { op: 'is', field: 'amount', value: spec.amount, type: 'number' },
    ],
    actions: [],
  });
}

// Mocks the schedules named in `specs` (schedule ids 1, 2, … in order) and
// returns one template per schedule.
function mockSchedules(
  specs: Record<string, ScheduleSpec>,
): ScheduleTemplate[] {
  const names = Object.keys(specs);
  vi.mocked(db.first).mockImplementation(
    async (_sql: string, params?: unknown[]) => {
      const name = (params as string[] | undefined)?.[0] ?? '';
      const spec = specs[name];
      return {
        id: names.indexOf(name) + 1,
        completed: spec.completed ?? 0,
        next_date: spec.nextDate
          ? Number(spec.nextDate.replaceAll('-', ''))
          : null,
      };
    },
  );
  vi.mocked(getRuleForSchedule).mockImplementation(async id =>
    ruleFor(Number(id), specs[names[Number(id) - 1]]),
  );
  return names.map(name => ({
    type: 'schedule',
    name,
    priority: 0,
    directive: 'template',
    full: specs[name].full ?? false,
  }));
}

type MockTransaction = {
  amount: number;
  date: string;
  schedule?: number | null;
  category?: string | null;
};

type QueryKind = 'posted' | 'unlinked' | 'linked';

// The forecast issues up to three transaction queries; tell them apart by
// their filters, since the aqlQuery mock ignores them.
function queryKind(query: ReturnType<typeof q>): QueryKind {
  const filters: ReadonlyArray<Record<string, unknown>> =
    query.serialize().filterExpressions;
  const scheduleFilter = filters.find(f => 'schedule' in f);
  if (scheduleFilter) {
    return scheduleFilter.schedule === null ? 'unlinked' : 'linked';
  }
  return 'posted';
}

type DateRange = { $gte?: string; $lt?: string };

function dateRange(query: ReturnType<typeof q>): DateRange {
  const date = query
    .serialize()
    .filterExpressions.find((f: Record<string, unknown>) => 'date' in f)
    ?.date as DateRange | DateRange[] | undefined;
  if (date === undefined) return {};
  const operators = Array.isArray(date) ? date : [date];
  return Object.fromEntries(
    operators.map(operator => Object.entries(operator)[0]),
  );
}

// Answers each query the way the database would: the transactions inside
// its date range, limited to unlinked or linked ones where it asks. A
// transaction is in defaultCategory unless it says otherwise.
function mockTransactionQueries(transactions: MockTransaction[]) {
  vi.mocked(aqlQuery).mockImplementation(async rawQuery => {
    const query = rawQuery as ReturnType<typeof q>;
    const kind = queryKind(query);
    const range = dateRange(query);
    const data = transactions
      .filter(
        t =>
          (range.$gte === undefined || t.date >= range.$gte) &&
          (range.$lt === undefined || t.date < range.$lt) &&
          (kind === 'posted' ||
            (kind === 'unlinked' ? t.schedule == null : t.schedule != null)),
      )
      .map(t => ({ category: defaultCategory.id, ...t }));
    return { data, dependencies: [] };
  });
}

// Monthly pay anchored on the 1st: every pay period is exactly a calendar
// month, '2024-13' being January 2024.
const monthlyOnTheFirst: PayPeriodConfig = {
  payFrequency: 'monthly',
  startDate: '2024-01-01',
};

function periodForCalendarMonth(month: string) {
  const [year, mm] = month.split('-');
  return `${year}-${Number(mm) + 12}`;
}

describe('runScheduleForecast in pay periods that are calendar months', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.getAccounts).mockResolvedValue([]);
    vi.mocked(isTrackingBudget).mockReturnValue(false);
    vi.mocked(aqlQuery).mockResolvedValue({ data: [], dependencies: [] });
    resetPayPeriodConfigForTesting();
  });

  afterEach(() => {
    vi.mocked(monthUtils.currentDay).mockReset();
    resetPayPeriodConfigForTesting();
  });

  type Case = {
    today: string;
    month: string;
    balance: number;
    schedules: Record<string, ScheduleSpec>;
    transactions?: MockTransaction[];
    tracking?: boolean;
  };

  const rent: ScheduleSpec = {
    date: { start: '2024-01-25', frequency: 'monthly' },
    amount: -100000,
    nextDate: '2024-09-25',
  };

  const cases: Record<string, Case> = {
    'a monthly bill in the current month': {
      today: '2024-09-15',
      month: '2024-09',
      balance: 0,
      schedules: { Rent: rent },
    },
    'a monthly bill in a past month, paid by hand, with later spending': {
      today: '2024-09-15',
      month: '2024-06',
      balance: 2500,
      schedules: { Rent: rent },
      transactions: [
        { amount: -100000, date: '2024-06-25' },
        { amount: -4000, date: '2024-10-03' },
      ],
    },
    'a yearly bill, budgeting ahead with some saved': {
      today: '2024-09-15',
      month: '2024-11',
      balance: 30000,
      schedules: {
        Insurance: {
          date: { start: '2025-03-15', frequency: 'yearly' },
          amount: -120000,
          nextDate: '2025-03-15',
        },
      },
    },
    'a weekly bill in the current month': {
      today: '2024-09-15',
      month: '2024-09',
      balance: 5000,
      schedules: {
        Groceries: {
          date: { start: '2024-01-01', frequency: 'weekly' },
          amount: -5000,
          nextDate: '2024-09-16',
        },
      },
    },
    'a daily bill in a leap February': {
      today: '2024-02-10',
      month: '2024-02',
      balance: 0,
      schedules: {
        Coffee: {
          date: { start: '2024-01-01', frequency: 'daily' },
          amount: -300,
          nextDate: '2024-02-11',
        },
      },
    },
    'a full-flag bill next to a yearly one': {
      today: '2024-09-15',
      month: '2024-09',
      balance: 10000,
      schedules: {
        Phone: {
          date: { start: '2024-01-20', frequency: 'monthly' },
          amount: -6000,
          nextDate: '2024-09-20',
          full: true,
        },
        Insurance: {
          date: { start: '2025-03-15', frequency: 'yearly' },
          amount: -120000,
          nextDate: '2025-03-15',
        },
      },
    },
    'a schedule completed this month with its payment linked': {
      today: '2024-09-15',
      month: '2024-09',
      balance: 0,
      schedules: {
        Loan: {
          date: { start: '2024-01-10', frequency: 'monthly' },
          amount: -25000,
          completed: 1,
          nextDate: '2024-09-10',
        },
        Rent: rent,
      },
      transactions: [{ amount: -25000, date: '2024-09-10', schedule: 1 }],
    },
    'a past-due bill still unpaid, budgeting ahead': {
      today: '2024-08-05',
      month: '2024-09',
      balance: 0,
      schedules: {
        Repair: { date: '2024-08-10', amount: -40000, nextDate: '2024-08-10' },
        Rent: { ...rent, nextDate: '2024-08-25' },
      },
    },
    'a bill paid early with a linked payment before the month': {
      today: '2024-08-31',
      month: '2024-09',
      balance: 100000,
      schedules: {
        Rent: {
          date: { start: '2024-01-01', frequency: 'monthly' },
          amount: -100000,
          nextDate: '2024-09-01',
        },
      },
      transactions: [{ amount: -100000, date: '2024-08-30', schedule: 1 }],
    },
    'a late linked payment of last month': {
      today: '2024-09-15',
      month: '2024-09',
      balance: 0,
      schedules: { Rent: rent },
      transactions: [{ amount: -100000, date: '2024-09-02', schedule: 1 }],
    },
    'several bills, budgeting far ahead with a surplus': {
      today: '2024-09-15',
      month: '2025-01',
      balance: 500000,
      schedules: {
        Rent: rent,
        Insurance: {
          date: { start: '2025-03-15', frequency: 'yearly' },
          amount: -120000,
          nextDate: '2025-03-15',
        },
        Groceries: {
          date: { start: '2024-01-01', frequency: 'weekly' },
          amount: -5000,
          nextDate: '2024-09-16',
        },
      },
    },
    'a past month in a tracking budget': {
      today: '2024-09-15',
      month: '2024-07',
      balance: 0,
      schedules: { Rent: rent },
      tracking: true,
    },
  };

  it.each(Object.entries(cases))(
    'matches the calendar forecast: %s',
    async (_label, testCase) => {
      vi.mocked(monthUtils.currentDay).mockReturnValue(testCase.today);
      vi.mocked(isTrackingBudget).mockReturnValue(testCase.tracking ?? false);
      const templates = mockSchedules(testCase.schedules);
      mockTransactionQueries(testCase.transactions ?? []);

      const forecast = async (month: string) => {
        const { t } = await createScheduleList(
          templates,
          month,
          defaultCategory,
        );
        const outflow = await buildMonthlyOutflow(
          t.filter(c => !c.template.full || c.completed),
          month,
          defaultCategory,
          t.filter(c => c.template.full && !c.isPastDue && !c.completed),
        );
        const result = await runScheduleForecast(
          templates,
          month,
          testCase.balance,
          0,
          defaultCategory,
        );
        return {
          outflow,
          toBudget: result.to_budget,
          perSchedule: [...result.perScheduleMonthly.entries()],
        };
      };

      const calendar = await forecast(testCase.month);
      setPayPeriodConfig(monthlyOnTheFirst);
      const periods = await forecast(periodForCalendarMonth(testCase.month));

      expect(periods).toEqual(calendar);
    },
  );
});

describe('buildMonthlyOutflow buckets occurrences into pay periods', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.getAccounts).mockResolvedValue([]);
    vi.mocked(isTrackingBudget).mockReturnValue(false);
    vi.mocked(aqlQuery).mockResolvedValue({ data: [], dependencies: [] });
  });

  afterEach(() => {
    resetPayPeriodConfigForTesting();
  });

  async function outflowFor(
    column: string,
    specs: Record<string, ScheduleSpec>,
  ) {
    const templates = mockSchedules(specs);
    const { t } = await createScheduleList(templates, column, defaultCategory);
    return buildMonthlyOutflow(t, column, defaultCategory);
  }

  describe('weekly pay', () => {
    beforeEach(() => {
      // Mondays: '2024-13' is Jan 1-7, … '2024-65' is Dec 30 - Jan 5.
      setPayPeriodConfig(weeklyConfig);
    });

    it('puts a weekly bill due on the first day of each period in that period', async () => {
      const outflow = await outflowFor('2024-13', {
        Bill: {
          date: { start: '2024-01-01', frequency: 'weekly' },
          amount: -1000,
        },
      });
      expect(outflow).toHaveLength(261);
      expect(outflow.every(amount => amount === 1000)).toBe(true);
    });

    it('puts a weekly bill due on the last day of each period in that period', async () => {
      const outflow = await outflowFor('2024-13', {
        Bill: {
          date: { start: '2024-01-07', frequency: 'weekly' },
          amount: -1000,
        },
      });
      expect(outflow.slice(0, 5)).toEqual([1000, 1000, 1000, 1000, 1000]);
      expect(outflow.every(amount => amount === 1000)).toBe(true);
    });

    it('puts a monthly bill in the one period holding its due date', async () => {
      const outflow = await outflowFor('2024-13', {
        Bill: {
          date: { start: '2024-01-15', frequency: 'monthly' },
          amount: -10000,
        },
      });
      // Jan 15 opens the third period; Feb 15 is in Feb 12-18, the seventh.
      expect(outflow.slice(0, 8)).toEqual([0, 0, 10000, 0, 0, 0, 10000, 0]);
    });

    it('carries a bill across the year-crossing period', async () => {
      expect(generatePayPeriods(2024, weeklyConfig).at(-1)).toEqual({
        monthId: '2024-65',
        startDate: '2024-12-30',
        endDate: '2025-01-05',
      });
      const outflow = await outflowFor('2024-64', {
        Bill: {
          date: { start: '2025-01-03', frequency: 'yearly' },
          amount: -5000,
        },
        Rent: {
          date: { start: '2024-01-06', frequency: 'monthly' },
          amount: -20000,
        },
      });
      // Dec 23-29: nothing. Dec 30 - Jan 5: the Jan 3 bill and Jan 6 rent
      // falls just after it, in '2025-13'.
      expect(outflow.slice(0, 3)).toEqual([0, 5000, 20000]);
    });
  });

  describe('biweekly pay', () => {
    const biweeklyConfig: PayPeriodConfig = {
      payFrequency: 'biweekly',
      startDate: '2024-01-01',
    };

    beforeEach(() => {
      // '2024-13' is Jan 1-14, '2024-14' Jan 15-28, … '2024-39' is
      // Dec 30 2024 - Jan 12 2025.
      setPayPeriodConfig(biweeklyConfig);
    });

    it('puts bills due on either boundary day in the right period', async () => {
      const outflow = await outflowFor('2024-13', {
        LastDay: {
          date: { start: '2024-01-14', frequency: 'yearly' },
          amount: -3000,
        },
        FirstDay: {
          date: { start: '2024-01-15', frequency: 'yearly' },
          amount: -7000,
        },
      });
      expect(outflow.slice(0, 3)).toEqual([3000, 7000, 0]);
    });

    it('puts both weekly occurrences of each period in it, across the year end', async () => {
      expect(generatePayPeriods(2024, biweeklyConfig).at(-1)).toEqual({
        monthId: '2024-39',
        startDate: '2024-12-30',
        endDate: '2025-01-12',
      });
      const outflow = await outflowFor('2024-38', {
        Weekly: {
          date: { start: '2024-12-16', frequency: 'weekly' },
          amount: -1000,
        },
        Monthly: {
          date: { start: '2024-01-01', frequency: 'monthly' },
          amount: -10000,
        },
      });
      // Dec 16-29, Dec 30 - Jan 12 (holding Jan 1), Jan 13-26, Jan 27 -
      // Feb 9 (holding Feb 1).
      expect(outflow.slice(0, 4)).toEqual([2000, 12000, 2000, 12000]);
    });
  });
});
