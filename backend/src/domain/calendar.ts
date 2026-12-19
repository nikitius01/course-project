import type { CalendarError, Pattern, Term } from '../../../shared/calendar.ts';

const dayMs = 86_400_000;

export class CalendarViolation extends Error {
  readonly detail: CalendarError;

  constructor(code: CalendarError['code'], field: string) {
    super(code);
    this.detail = { code, field };
  }
}

// Считаем календарные дни в UTC, чтобы результат не зависел от часового пояса сервера.
function day(value: string, field: string): number {
  const ms = Date.parse(value + 'T00:00:00Z');
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(ms) ||
    new Date(ms).toISOString().slice(0, 10) !== value
  ) {
    throw new CalendarViolation('INVALID_DATE', field);
  }

  return ms / dayMs;
}

export function datesFor(term: Term, pattern: Pattern): string[] {
  const start = day(term.startsOn, 'term.startsOn');
  const end = day(term.endsOn, 'term.endsOn');
  if (new Date(start * dayMs).getUTCDay() !== 1) {
    throw new CalendarViolation('INVALID_TERM', 'term.startsOn');
  }
  if (end < start || end - start > 182) {
    throw new CalendarViolation('INVALID_TERM', 'term.endsOn');
  }

  if (pattern.kind === 'once') {
    const date = day(pattern.date, 'pattern.date');
    if (date < start || date > end || (date - start) % 7 === 6) {
      throw new CalendarViolation('OUTSIDE_CALENDAR', 'pattern.date');
    }

    return [pattern.date];
  }

  const { dayOfWeek, weekType } = pattern;
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 6) {
    throw new CalendarViolation('INVALID_PATTERN', 'pattern.dayOfWeek');
  }
  if (!['ALL', 'ODD', 'EVEN'].includes(weekType)) {
    throw new CalendarViolation('INVALID_PATTERN', 'pattern.weekType');
  }

  const first = start + dayOfWeek - 1 + (weekType === 'EVEN' ? 7 : 0);
  const step = weekType === 'ALL' ? 7 : 14;
  const dates: string[] = [];
  for (let d = first; d <= end; d += step) {
    dates.push(new Date(d * dayMs).toISOString().slice(0, 10));
  }

  return dates;
}
