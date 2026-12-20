import { roles } from '../../../shared/auth.ts';
import { AppError } from './errors.ts';

const text = (maxLength: number) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  pattern: '^\\S(?:.*\\S)?$',
});

const integer = (maximum: number) => ({ type: 'integer', minimum: 1, maximum });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const time = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' };
export const temporary = { type: 'string', minLength: 12, maxLength: 128 };

export type Resource = {
  path: string;
  table: string;
  key: string;
  fields: Record<string, object>;
  optional?: string[];
  createKey?: string;
  private?: boolean;
};

// Имена таблиц и столбцов берём только из этого реестра. Ключ профиля совпадает с ключом человека.
export const resources: Resource[] = [
  {
    path: 'people',
    table: 'person',
    key: 'person_id',
    private: true,
    optional: ['email', 'phone'],
    fields: {
      fullName: text(150),
      email: nullable({ ...text(254), pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }),
      phone: nullable(text(30)),
    },
  },
  {
    path: 'students',
    table: 'student',
    key: 'person_id',
    createKey: 'personId',
    private: true,
    fields: { personId: id, studentNumber: text(30), groupId: id },
  },
  {
    path: 'teachers',
    table: 'teacher',
    key: 'person_id',
    createKey: 'personId',
    fields: { personId: id, department: text(120), position: text(80) },
  },
  {
    path: 'administrators',
    table: 'administrator',
    key: 'person_id',
    createKey: 'personId',
    private: true,
    fields: { personId: id, adminLevel: integer(3) },
  },
  {
    path: 'groups',
    table: 'academic_group',
    key: 'group_id',
    optional: ['parentGroupId', 'facultyId'],
    fields: {
      name: text(40),
      course: integer(6),
      facultyId: id,
      specialty: text(160),
      parentGroupId: nullable(id),
    },
  },
  {
    path: 'disciplines',
    table: 'discipline',
    key: 'discipline_id',
    fields: { name: text(180), shortName: text(40), hours: integer(2147483647) },
  },
  {
    path: 'buildings',
    table: 'building',
    key: 'building_id',
    fields: { name: text(100), address: text(200) },
  },
  {
    path: 'rooms',
    table: 'room',
    key: 'room_id',
    fields: {
      buildingId: id,
      number: text(20),
      capacity: integer(2147483647),
      roomType: { enum: ['LECTURE', 'LAB', 'COMPUTER', 'GENERAL', 'SPORT'] },
    },
  },
  {
    path: 'time-slots',
    table: 'time_slot',
    key: 'slot_id',
    createKey: 'slotId',
    fields: { slotId: integer(32767), lessonNo: integer(32767), startTime: time, endTime: time },
  },
  {
    path: 'terms',
    table: 'academic_term',
    key: 'term_id',
    fields: {
      academicYear: { type: 'string', pattern: '^[0-9]{4}/[0-9]{4}$' },
      semester: integer(2),
      startsOn: date,
      endsOn: date,
    },
  },
  {
    path: 'accounts',
    table: 'user_account',
    key: 'account_id',
    createKey: 'personId',
    private: true,
    fields: {
      personId: id,
      login: { ...text(60), pattern: '^\\S+$' },
      role: { enum: roles },
      isActive: { type: 'boolean' },
    },
    optional: ['isActive'],
  },
];

export function bodySchema(resource: Resource, create: boolean) {
  const properties = { ...resource.fields };
  if (!create && resource.createKey) {
    delete properties[resource.createKey];
  }
  if (create && resource.path === 'accounts') {
    properties.temporaryPassword = temporary;
  }

  return {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties,
    required: create ? Object.keys(properties).filter((k) => !resource.optional?.includes(k)) : [],
  };
}

export function checkId(value: string, slot = false) {
  if (!/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > (slot ? 32767n : 9223372036854775807n)) {
    throw new AppError(400, 'INVALID_ID', 'Некорректный идентификатор.');
  }

  return value;
}

export function validateFields(data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    if (key.endsWith('Id') && typeof value === 'string') {
      checkId(value);
    }
    if (typeof value === 'string' && value.includes('\0')) {
      throw new AppError(400, 'INVALID_TEXT', 'Недопустимый символ в поле.');
    }
  }

  if (typeof data.academicYear === 'string') {
    const [start, end] = data.academicYear.split('/').map(Number);
    if (end !== start! + 1) {
      throw new AppError(422, 'INVALID_YEAR', 'Укажите два последовательных учебных года.');
    }
  }
}
