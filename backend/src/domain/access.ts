import type { Role, UserProfile } from '../../../shared/auth.ts';
import { AppError } from './errors.ts';

export const permissions = {
  'calendar.read': ['ADMIN', 'DISPATCHER', 'TEACHER', 'STUDENT'],
  'calendar.export': ['ADMIN', 'DISPATCHER', 'TEACHER', 'STUDENT'],
  'catalog.read': ['ADMIN', 'DISPATCHER'],
  'catalog.write': ['ADMIN'],
  'accounts.manage': ['ADMIN'],
  'planning.manage': ['DISPATCHER'],
  'generation.manage': ['DISPATCHER'],
  'publication.manage': ['DISPATCHER'],
  'changes.manage': ['DISPATCHER'],
  'audit.read': ['DISPATCHER'],
  'workload.read': ['TEACHER', 'DISPATCHER'],
  'blocks.read': ['TEACHER', 'DISPATCHER'],
  'blocks.manage': ['TEACHER'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof permissions;

export function authorize(user: UserProfile, permission: Permission): void {
  if (user.mustChangePassword) {
    throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Сначала смените временный пароль.');
  }

  const allowed: readonly Role[] = permissions[permission];
  if (!allowed.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', 'Действие недоступно для вашей роли.');
  }
}

// Идентификатор преподавателя берём только из профиля текущего пользователя.
// Диспетчеру показываем занятость, скрывая личную причину.
export function teacherScope(
  user: UserProfile,
  teacherId: string,
  action: 'workload' | 'read' | 'write',
) {
  authorize(
    user,
    action === 'workload' ? 'workload.read' : action === 'write' ? 'blocks.manage' : 'blocks.read',
  );
  if (
    !/^[1-9]\d{0,18}$/.test(teacherId) ||
    BigInt(teacherId) > 9223372036854775807n ||
    (user.role === 'TEACHER' && teacherId !== user.teacherId)
  ) {
    throw new AppError(404, 'NOT_FOUND', 'Объект не найден.');
  }

  return { teacherId, includeReason: user.role === 'TEACHER' };
}
