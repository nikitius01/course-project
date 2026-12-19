export const roles = ['ADMIN', 'DISPATCHER', 'TEACHER', 'STUDENT'] as const;

export type Role = (typeof roles)[number];

export type UserProfile = {
  id: string;
  personId: string;
  login: string;
  fullName: string;
  role: Role;
  mustChangePassword: boolean;
  groupId: string | null;
  teacherId: string | null;
};

export type SessionResponse = { user: UserProfile; csrfToken: string };
