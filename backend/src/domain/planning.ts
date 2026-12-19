import type { Pattern, Term } from '../../../shared/calendar.ts';
import { datesFor } from './calendar.ts';
import { AppError } from './errors.ts';

export type Entry = {
  entryNo: number;
  loadId: string;
  teacherId: string;
  roomId: string;
  slotId: number;
  pinned: boolean;
  pattern: Pattern;
};

export type Occupied = {
  scheduleId: string;
  entryNo: number;
  groupId: string;
  teacherId: string;
  roomId: string;
  date: string;
  slotId: number;
};

export type Room = {
  id: string;
  number: string;
  buildingId: string;
  building: string;
  capacity: number;
  roomType: string;
};

export type Load = {
  id: string;
  groupId: string;
  termId: string;
  disciplineId: string;
  lessonType: string;
  pairCount: number;
  requiredRoomType: string | null;
};

export type Conflict = {
  code: string;
  field: string;
  date: string;
  slotId: number;
  lessonNo: number;
  resourceId: string;
  action: string;
  details?: Record<string, string | number>;
};

export type Context = {
  term: Term;
  groupId: string;
  students: number;
  related: Set<string>;
  slots: Map<number, number>;
  rooms: Room[];
  permissions: Set<string>;
  blocked: Set<string>;
  occupied: Map<string, Occupied[]>;
};

export const slotKey = (date: string, slot: number) => date + '/' + slot;

export function expand(term: Term, pattern: Pattern) {
  const dates = datesFor(term, pattern);
  if (!dates.length) {
    throw new AppError(422, 'NO_DATES', 'В семестре нет дат для этого повторения.');
  }

  return dates;
}

// Генератор проверяет варианты по одному снимку без повторных запросов на каждую дату.
export function conflicts(
  ctx: Context,
  dates: string[],
  slotId: number,
  room: Room,
  requiredType: string | null,
  teacher?: { id: string; disciplineId: string },
  exclude?: { scheduleId: string; entryNo: number },
): Conflict[] {
  const lessonNo = ctx.slots.get(slotId);
  if (!lessonNo) {
    throw new AppError(422, 'INVALID_SLOT', 'Выберите существующую пару.');
  }

  const result: Conflict[] = [];
  for (const date of dates) {
    const key = slotKey(date, slotId);

    function add(
      code: string,
      field: string,
      resourceId: string,
      action: string,
      details?: Record<string, string | number>,
    ) {
      result.push({
        code,
        field,
        date,
        slotId,
        lessonNo: lessonNo!,
        resourceId,
        action,
        ...(details ? { details } : {}),
      });
    }

    if (!ctx.students) {
      add('EMPTY_GROUP', 'groupId', ctx.groupId, 'Уточните состав группы.');
    }
    if (room.capacity < ctx.students) {
      add('ROOM_CAPACITY', 'roomId', room.id, 'Выберите аудиторию большей вместимости.', {
        required: ctx.students,
        available: room.capacity,
        missing: ctx.students - room.capacity,
      });
    }
    if (requiredType && requiredType !== room.roomType) {
      add('ROOM_TYPE', 'roomId', room.id, 'Выберите помещение требуемого типа.', {
        required: requiredType,
        actual: room.roomType,
      });
    }
    if (teacher) {
      if (!ctx.permissions.has(teacher.id + '/' + teacher.disciplineId)) {
        add('NO_TEACHER_PERMISSION', 'teacherId', teacher.id, 'Выберите преподавателя с допуском.');
      }
      if (ctx.blocked.has(teacher.id + '/' + key)) {
        add(
          'TEACHER_UNAVAILABLE',
          'teacherId',
          teacher.id,
          'Выберите другую дату или преподавателя.',
        );
      }
    }

    for (const other of ctx.occupied.get(key) ?? []) {
      if (other.scheduleId === exclude?.scheduleId && other.entryNo === exclude.entryNo) {
        continue;
      }

      const link = { scheduleId: other.scheduleId, entryNo: other.entryNo };
      if (ctx.related.has(other.groupId)) {
        add('GROUP_BUSY', 'groupId', other.groupId, 'Измените время занятия.', link);
      }
      if (other.roomId === room.id) {
        add('ROOM_BUSY', 'roomId', room.id, 'Выберите свободную аудиторию.', link);
      }
      if (teacher?.id === other.teacherId) {
        add('TEACHER_BUSY', 'teacherId', teacher.id, 'Измените время или преподавателя.', link);
      }
    }
  }

  return result;
}
