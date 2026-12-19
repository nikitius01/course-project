// DTO contain civil dates, not instants or local JavaScript Date objects.
export type Term = { startsOn: string; endsOn: string };
export type Pattern =
  | { kind: 'once'; date: string }
  | { kind: 'weekly'; dayOfWeek: number; weekType: 'ALL' | 'ODD' | 'EVEN' };

export type PreviewRequest = { term: Term; pattern: Pattern };
export type PreviewResult = { dates: string[]; count: number };
export type CalendarError = {
  code: 'INVALID_DATE' | 'INVALID_TERM' | 'INVALID_PATTERN' | 'OUTSIDE_CALENDAR';
  field: string;
};
