// Offline architecture check. The production worker will claim jobs from PostgreSQL.
import { preview } from '../application/preview.ts';
import type { PreviewRequest } from '../../../shared/calendar.ts';

const input = await process.stdin.setEncoding('utf8').toArray();
const batch: PreviewRequest[] = JSON.parse(input.join(''));
console.log(JSON.stringify(batch.map(preview)));
