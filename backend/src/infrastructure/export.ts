import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';
import { lessons } from '../../../shared/lessons.ts';
import type { calendar, Period, Position } from './calendar.ts';

type Schedule = Awaited<ReturnType<typeof calendar>>;
type Change = Schedule['changes'][number];

function status(c: Change) {
  if (c.cancelled) {
    return 'Отмена';
  }
  if (c.moved && c.replaced) {
    return 'Перенос и замена';
  }

  return c.moved ? 'Перенос' : 'Замена';
}

const date = (value: string) => value.split('-').reverse().join('.');
const time = (p: Position) => p.startTime + (p.endTime ? '–' + p.endTime : '');
const room = (p: Position) => p.building + ' · ' + p.room;
const resolve = createRequire(import.meta.url).resolve;

const ink = '153348',
  teal = '006B61',
  pale = 'E4F3EF';

export async function exportFile(data: Schedule, period: Period, format: 'pdf' | 'xlsx') {
  const title =
    date(period.from) +
    ' — ' +
    date(period.to) +
    '   /   Действующих пар · ' +
    data.activeCount +
    (data.publicationState === 'PARTIAL' ? '   /   Частичная публикация' : '');
  return format === 'pdf' ? pdf(data, title) : workbook(data, title);
}

async function pdf(data: Schedule, title: string) {
  const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: false });
  doc.registerFont('normal', resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
  doc.registerFont('bold', resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((ok, fail) => {
    doc
      .on('data', (chunk) => chunks.push(chunk))
      .on('end', () => ok(Buffer.concat(chunks)))
      .on('error', fail);
  });
  let y = 0,
    page = 0;
  const font = (size: number, bold = false) => doc.font(bold ? 'bold' : 'normal').fontSize(size);
  const text = (
    value: string,
    x: number,
    top: number,
    width: number,
    size = 9,
    bold = false,
    color = ink,
  ) =>
    font(size, bold)
      .fillColor('#' + color)
      .text(value, x, top, { width });

  function nextPage() {
    doc.addPage();
    text('Пара   /   Расписание', 32, 27, 400, 16, true, teal);
    text(title, 32, 55, 531, 10, true);
    text(data.description, 32, 74, 531);
    y = doc.y + 13;
    doc.rect(32, 797, 531, 1).fill('#C8DEDA');
    text('Электронное расписание   /   Версия ' + data.revision, 32, 806, 420, 8);
    text('Стр. ' + ++page, 493, 806, 70, 8, true);
  }

  let section = '';

  function row(label: string, cells: [string, number][], changed = false) {
    const height =
      14 + Math.max(...cells.map(([s, w]) => font(9).heightOfString(s, { width: w - 12 })));
    if (y + height + (section === label ? 0 : 26) > 786) {
      nextPage();
      section = '';
    }
    if (section !== label) {
      section = label;
      doc.rect(32, y, 531, 24).fill('#' + teal);
      text(label, 40, y + 6, 511, 10, true, 'FFFFFF');
      y += 26;
    }
    if (changed) {
      doc.rect(32, y, 531, height).fill('#' + pale);
    }

    let x = 32;
    for (const [s, w] of cells) {
      text(s, x + 6, y + 6, w - 12);
      x += w;
    }

    y += height;
    doc.rect(32, y - 1, 531, 0.5).fill('#C8DEDA');
  }

  nextPage();
  const weekdays = new Intl.DateTimeFormat('ru', { weekday: 'long', timeZone: 'UTC' });
  const marks = new Map(data.changes.map((c) => [c.id, status(c)]));
  if (!data.activeCount) {
    row('Занятия', [['Нет действующих пар за выбранный период.', 531]]);
  }

  let i = 0;
  for (const p of data.lessons) {
    if (++i % 50 === 0) {
      await setImmediate();
    }

    row(
      date(p.date) + '   /   ' + weekdays.format(new Date(p.date)),
      [
        [p.lessonNo + ' пара\n' + time(p), 83],
        [
          (p.sourceTitle || p.discipline + '\n' + lessons[p.lessonType]) +
            (p.changed ? ' · ' + marks.get(p.id) : ''),
          183,
        ],
        [p.group + '\n' + room(p), 122],
        [p.teacher, 143],
      ],
      p.changed,
    );
  }

  const summary = (p: Position) =>
    [date(p.date), p.lessonNo + ' пара', time(p), p.discipline, p.teacher, room(p)].join(' · ');
  for (const c of data.changes) {
    if (++i % 50 === 0) {
      await setImmediate();
    }

    row('Изменения', [
      [status(c) + '\n' + c.original.group + '\n' + lessons[c.lessonType], 115],
      ['Было — ' + summary(c.original) + (c.current ? '\nСтало — ' + summary(c.current) : ''), 416],
    ]);
  }

  doc.end();

  return result;
}

async function workbook(data: Schedule, title: string) {
  const book = new ExcelJS.Workbook();
  const fields = [
    'Дата',
    'Пара',
    'Начало',
    'Конец',
    'Дисциплина',
    'Преподаватель',
    'Корпус',
    'Аудитория',
  ];
  const widths = [15, 9, 12, 12, 36, 32, 20, 16];
  const clock = (s: string) => Number(s.slice(0, 2)) / 24 + Number(s.slice(3, 5)) / 1440;
  const values = (p: Position) => [
    new Date(p.date + 'T00:00:00Z'),
    p.lessonNo,
    clock(p.startTime),
    p.endTime ? clock(p.endTime) : '',
    p.sourceTitle || p.discipline,
    p.teacher,
    p.building,
    p.room,
  ];

  function sheet(
    name: string,
    headers: string[],
    sizes: number[],
    rows: (string | Date | number)[][],
  ) {
    const s = book.addWorksheet(name, {
      views: [{ state: 'frozen', ySplit: 4, xSplit: 2 }],
      pageSetup: {
        orientation: 'landscape',
        paperSize: 9,
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        printTitlesRow: '1:4',
      },
    });
    s.columns = sizes.map((width) => ({ width }));
    for (const label of ['Пара   /   ' + name, title, data.description]) {
      const r = s.addRow([label]);
      s.mergeCells(r.number, 1, r.number, headers.length);
      r.height = r.number === 3 ? Math.max(24, 16 * Math.ceil(label.length / 100)) : 24;
    }

    s.addRow(headers).height = 34;
    s.addRows(rows);
    if (rows.length) {
      s.autoFilter = {
        from: { row: 4, column: 1 },
        to: { row: 4 + rows.length, column: headers.length },
      };
    }

    s.eachRow((r, n) => {
      const dark = n === 1 || n === 4;
      r.eachCell((cell, k) => {
        cell.font = {
          name: 'Calibri',
          bold: n <= 4,
          size: n === 1 ? 14 : 11,
          color: { argb: 'FF' + (dark ? 'FFFFFF' : ink) },
        };
        cell.alignment = { vertical: 'middle', wrapText: true };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FF' + (dark ? teal : n % 2 ? pale : 'FFFFFF') },
        };
        if (n > 4) {
          const h = headers[k - 1]!;
          if (h.endsWith('Дата')) {
            cell.numFmt = 'dd.mm.yyyy';
          }
          if (/(Начало|Конец)$/.test(h)) {
            cell.numFmt = 'hh:mm';
          }
        }
      });
    });
  }

  const marks = new Map(data.changes.map((c) => [c.id, status(c)]));
  sheet(
    'Занятия',
    [...fields, 'Группа', 'Вид', 'Изменение'],
    [...widths, 20, 20, 24],
    data.lessons.map((p) => [...values(p), p.group, lessons[p.lessonType]!, marks.get(p.id) ?? '']),
  );
  sheet(
    'Изменения',
    [
      'Изменение',
      'Группа',
      'Вид',
      ...fields.map((f) => 'Было · ' + f),
      ...fields.map((f) => 'Стало · ' + f),
    ],
    [24, 20, 20, ...widths, ...widths],
    data.changes.map((c) => [
      status(c),
      c.original.group,
      lessons[c.lessonType]!,
      ...values(c.original),
      ...(c.current ? values(c.current) : []),
    ]),
  );

  return Buffer.from(await book.xlsx.writeBuffer());
}
