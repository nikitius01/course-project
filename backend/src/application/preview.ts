import { datesFor } from '../domain/calendar.ts';
import type { PreviewRequest, PreviewResult } from '../../../shared/calendar.ts';

export function preview({ term, pattern }: PreviewRequest): PreviewResult {
  const dates = datesFor(term, pattern);
  return { dates, count: dates.length };
}
