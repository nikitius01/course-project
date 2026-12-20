import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import {
  BrowserRouter,
  Link,
  NavLink,
  Navigate,
  Routes,
  Route,
  useNavigate,
  useLocation,
} from 'react-router-dom';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  CalendarDays,
  BookOpen,
  Layers,
  UserCircle,
  CalendarOff,
  ChartColumn,
  Users,
  Library,
  LogOut,
  GraduationCap,
  Clock3,
  ArrowRight,
  Eye,
  EyeOff,
  NotebookPen,
  History,
  WandSparkles,
  Send,
  Archive,
  Menu,
  X,
  School,
} from 'lucide-react';
import type { SessionResponse, UserProfile } from '../../shared/auth';
import {
  client,
  api,
  Look,
  User,
  all,
  Status,
  demo,
  token,
  roles,
  useAction,
  fields,
  Row,
} from './ui';
import Calendar, { Teacher } from './Calendar';
import Admin from './Admin';
import Planning from './Planning';
import Campus from './Campus';
import '@fontsource-variable/manrope';
import './base.css';
import styles from './login.module.css';

function Brand() {
  return (
    <div className="brand">
      <span>
        <BookOpen size={23} />
      </span>
      Пара
    </div>
  );
}

const demos = [
  ['student1', 'Студент', GraduationCap],
  ['teacher1', 'Преподаватель', School],
  ['dispatcher', 'Диспетчер', Layers],
  ['admin', 'Администратор', Users],
] as const;

function Auth({ user, update }: { user?: UserProfile; update: (s?: SessionResponse) => void }) {
  const nav = useNavigate(),
    a = useAction(),
    [show, toggle] = useState(false),
    [changed, setChanged] = useState(false);
  const login = (name: string, pass?: string) =>
    a.run(async () => {
      const s = pass
        ? await api('session', 'POST', { login: name, password: pass })
        : await api('/demo/' + name, 'POST');
      update(s as SessionResponse);
      nav('/', { replace: true });
    });
  const form = (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        const f = fields(e.currentTarget);
        if (!user) {
          return void login(f.login, f.password);
        }

        void a.run(async () => {
          if (f.next !== f.repeat) {
            throw Error('Пароли не совпадают');
          }

          await api('me/password', 'PUT', { currentPassword: f.password, newPassword: f.next });
          setChanged(true);
          update();
          nav('/login?changed=1');
        });
      }}
    >
      {!user && (
        <label>
          Логин
          <input name="login" autoComplete="username" placeholder="Введите логин" required />
        </label>
      )}
      <label>
        {user ? 'Текущий пароль' : 'Пароль'}
        <div className="pass">
          <input
            name="password"
            type={show ? 'text' : 'password'}
            placeholder="Введите пароль"
            autoComplete="current-password"
            required
          />
          <button
            type="button"
            className="icon"
            aria-label="Показать или скрыть пароль"
            onClick={() => toggle(!show)}
          >
            {show ? <EyeOff /> : <Eye />}
          </button>
        </div>
      </label>
      {user && (
        <>
          <label>
            Новый пароль
            <input
              name="next"
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              placeholder="Не менее 12 символов"
              required
            />
          </label>
          <label>
            Повторите пароль
            <input name="repeat" type="password" autoComplete="new-password" required />
          </label>
        </>
      )}
      {a.message}
      <button className="primary" disabled={a.busy}>
        {user ? 'Сменить пароль' : 'Войти'} <ArrowRight />
      </button>
    </form>
  );
  if (user && !user.mustChangePassword) {
    return (
      <>
        <h1>Профиль</h1>
        <section className="panel narrow">
          <h2>{user.fullName}</h2>
          <p>
            {roles[user.role]} · {user.login}
          </p>
          <h3>Смена пароля</h3>
          {form}
        </section>
      </>
    );
  }

  return (
    <div className={styles.login}>
      <aside>
        <Brand />
        <div className={styles.intro}>
          <h1>
            Электронное
            <br />
            расписание
          </h1>
          <p>Занятия, аудитории и изменения в одном месте</p>
        </div>
        <Campus />
      </aside>
      <main>
        <div>
          <div className={styles.mobile}>
            <Brand />
          </div>
          <h1>{user ? 'Смените пароль' : 'Вход в систему'}</h1>
          <p>
            {user
              ? 'Установите постоянный пароль для ' + user.login
              : changed || location.search.includes('changed=1')
                ? 'Пароль обновлён. Войдите с новым паролем.'
                : 'Используйте учётную запись университета'}
          </p>
          {form}
          {user ? (
            <button
              className="plain"
              onClick={() =>
                a.run(async () => {
                  await api('session', 'DELETE');
                  update();
                })
              }
            >
              Выйти
            </button>
          ) : (
            demo && (
              <>
                <div className={styles.rule}>Демо-вход без пароля</div>
                <div className={styles.roles}>
                  {demos.map(([id, name, I]) => (
                    <button key={id} disabled={a.busy} onClick={() => login(id)}>
                      <I />
                      {name}
                    </button>
                  ))}
                </div>
              </>
            )
          )}
        </div>
      </main>
    </div>
  );
}

function Shell({ user, update }: { user: UserProfile; update: (s?: SessionResponse) => void }) {
  const u = user.role,
    admin = u === 'ADMIN',
    planner = u === 'DISPATCHER',
    teacher = u === 'TEACHER',
    loc = useLocation(),
    nav = useNavigate(),
    [menu, setMenu] = useState(false);
  const home = admin ? '/admin/catalog/groups' : planner ? '/planning' : '/calendar';
  const look = useQuery({
    queryKey: [user.id, 'lookups'],
    queryFn: async () =>
      Object.fromEntries(
        await Promise.all(
          [
            'terms',
            'faculties',
            'groups',
            'teachers',
            'rooms',
            'buildings',
            'time-slots',
            'disciplines',
          ].map(async (k) => [k, await all('lookups/' + k)] as const),
        ),
      ),
  });
  useEffect(() => {
    setMenu(false);
    if (!loc.pathname.startsWith('/calendar')) {
      window.scrollTo(0, 0);
    }
  }, [loc.pathname]);
  const item = (url: string, name: string, I: typeof Users) => (
    <NavLink end={url === '/planning'} to={url}>
      <I />
      {name}
    </NavLink>
  );
  const logout = async () => {
    try {
      await api('session', 'DELETE');
    } finally {
      update();
      nav('/login');
    }
  };

  return (
    <User.Provider value={user}>
      <Look.Provider value={look.data || {}}>
        <div className="shell">
          <aside className={menu ? 'open' : ''}>
            <Brand />
            <nav>
              {planner && item('/planning', 'Версии', Layers)}
              {admin && (
                <>
                  {item('/admin/catalog', 'Справочники', Library)}
                  {item('/admin/accounts', 'Пользователи', Users)}
                </>
              )}
              {item('/calendar', 'Расписание', CalendarDays)}
              {teacher && (
                <>
                  {item('/teacher/workload', 'Моя нагрузка', ChartColumn)}
                  {item('/teacher/blocks', 'Недоступность', CalendarOff)}
                </>
              )}
              {planner && (
                <>
                  {item('/planning/loads', 'Нагрузка', NotebookPen)}
                  {item('/planning/generation', 'Генерация', WandSparkles)}
                  {item('/planning/publish', 'Публикация', Send)}
                  {item('/planning/archive', 'Архив', Archive)}
                  {item('/planning/changes', 'Журнал', History)}
                </>
              )}
              {item('/profile', 'Профиль', UserCircle)}
            </nav>
            <button className="plain" onClick={logout}>
              <LogOut /> Выйти
            </button>
          </aside>
          <div className="content">
            <header className="top">
              <button className="mobile icon" aria-label="Меню" onClick={() => setMenu(!menu)}>
                {menu ? <X /> : <Menu />}
              </button>
              <div className="row">
                <Clock3 /> Минск {demo && <span className="chip">Демо</span>}
              </div>
              <Link to="/profile" className="identity">
                <span>
                  {user.fullName}
                  <small>{roles[u]}</small>
                </span>
                <b>{user.fullName[0]}</b>
              </Link>
            </header>
            <main>
              <Status q={look} />
              {look.data && (
                <Routes>
                  <Route path="/profile" element={<Auth user={user} update={update} />} />
                  <Route path="/calendar/*" element={<Calendar />} />
                  {teacher && (
                    <Route path="/teacher/:mode" element={<Teacher key={loc.pathname} />} />
                  )}
                  {planner && (
                    <Route path="/planning/*" element={<Planning key={loc.pathname} />} />
                  )}
                  {admin && <Route path="/admin/*" element={<Admin key={loc.pathname} />} />}
                  <Route path="*" element={<Navigate to={home} replace />} />
                </Routes>
              )}
            </main>
          </div>
        </div>
      </Look.Provider>
    </User.Provider>
  );
}

function App() {
  const route = useLocation();
  const [s, set] = useState<SessionResponse | null>(),
    [error, fail] = useState(false);

  function update(value?: SessionResponse) {
    token(value?.csrfToken || '');
    client.clear();
    set(value || null);
  }

  useEffect(() => {
    const expire = () => update();
    window.addEventListener('expired', expire);
    api('session')
      .then((v) => update(v as SessionResponse))
      .catch((e) => {
        if (e.status === 401) {
          expire();
        } else {
          fail(true);
        }
      });

    return () => window.removeEventListener('expired', expire);
  }, []);
  if (s === undefined) {
    return (
      <div className="empty">
        {error ? (
          <button onClick={() => location.reload()}>Повторить подключение</button>
        ) : (
          'Загрузка…'
        )}
      </div>
    );
  }
  if (!s && route.pathname !== '/login') {
    return <Navigate to="/login" replace />;
  }
  if (!s || s.user.mustChangePassword) {
    return <Auth key={s?.user.id} user={s?.user} update={update} />;
  }

  return <Shell user={s.user} update={update} />;
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </QueryClientProvider>,
);
