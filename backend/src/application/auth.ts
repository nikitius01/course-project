import type { UserProfile } from '../../../shared/auth.ts';
import { AppError, invalidCredentials, unauthenticated } from '../domain/errors.ts';

export type Credentials = { user: UserProfile; passwordHash: string; active: boolean };

export interface AuthRepository {
  credentials(login: string): Promise<Credentials | null>;
  credentialsById(id: string): Promise<Credentials | null>;
  issueSession(
    snapshot: Credentials,
    tokenHash: Buffer,
    expiresAt: Date,
  ): Promise<UserProfile | null>;
  session(tokenHash: Buffer): Promise<UserProfile | null>;
  revoke(tokenHash: Buffer): Promise<void>;
  replacePassword(
    id: string,
    expectedHash: string,
    tokenHash: Buffer,
    newHash: string,
  ): Promise<boolean>;
}

export type Passwords = {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
};

export class AuthService {
  private readonly repository: AuthRepository;
  private readonly passwords: Passwords;
  private readonly dummyHash: Promise<string>;

  constructor(repository: AuthRepository, passwords: Passwords, dummyHash: Promise<string>) {
    this.repository = repository;
    this.passwords = passwords;
    this.dummyHash = dummyHash;
  }

  async login(login: string, password: string, tokenHash: Buffer, expiresAt: Date) {
    const found = await this.repository.credentials(login);
    const valid = await this.passwords.verify(
      password,
      found?.passwordHash ?? (await this.dummyHash),
    );
    if (!found || !valid || !found.active) {
      throw invalidCredentials();
    }

    const user = await this.repository.issueSession(found, tokenHash, expiresAt);
    if (!user) {
      throw invalidCredentials();
    }

    return user;
  }

  async authenticate(tokenHash: Buffer) {
    const user = await this.repository.session(tokenHash);
    if (!user) {
      throw unauthenticated();
    }

    return user;
  }

  async logout(tokenHash: Buffer) {
    await this.repository.revoke(tokenHash);
  }

  async changePassword(
    user: UserProfile,
    tokenHash: Buffer,
    currentPassword: string,
    newPassword: string,
  ) {
    if (
      [...newPassword].length < 12 ||
      [...newPassword].length > 128 ||
      Buffer.byteLength(newPassword, 'utf8') > 512
    ) {
      throw new AppError(
        422,
        'PASSWORD_POLICY',
        'Новый пароль должен содержать от 12 до 128 символов.',
      );
    }

    const found = await this.repository.credentialsById(user.id);
    if (!found || !found.active) {
      throw unauthenticated();
    }
    if (!(await this.passwords.verify(currentPassword, found.passwordHash))) {
      throw new AppError(401, 'CURRENT_PASSWORD_INVALID', 'Текущий пароль неверен.');
    }
    if (newPassword === currentPassword) {
      throw new AppError(422, 'PASSWORD_UNCHANGED', 'Новый пароль должен отличаться от текущего.');
    }

    const replacement = await this.passwords.hash(newPassword);
    if (
      !(await this.repository.replacePassword(user.id, found.passwordHash, tokenHash, replacement))
    ) {
      throw unauthenticated();
    }
  }
}
