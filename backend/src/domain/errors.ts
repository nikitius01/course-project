export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const unauthenticated = () =>
  new AppError(401, 'UNAUTHENTICATED', 'Требуется вход в систему.');

export const invalidCredentials = () =>
  new AppError(
    401,
    'INVALID_CREDENTIALS',
    'Не удалось войти. Проверьте данные или обратитесь к администратору.',
  );
