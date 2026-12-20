import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { generate, plan } from '../database/migrate.ts';
import { createApi } from '../backend/src/api/app.ts';
import { registerAssets } from '../backend/src/api/assets.ts';
import { Database } from '../backend/src/infrastructure/database.ts';
import { runOne } from '../backend/src/worker/generation.ts';
import { createServer } from 'node:net';
import { once } from 'node:events';

const secrets = generate();

function docker(args, input) {
  const r = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 90000 });
  if (r.status !== 0) {
    throw Error(r.stderr || 'Ошибка Docker');
  }

  return r.stdout.trim();
}

const host = '127.0.0.1';
let api, browser, worker, container;

try {
  container = docker([
    'run',
    '--rm',
    '-d',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-p',
    host + '::5432',
    '-e',
    'POSTGRES_PASSWORD=' + secrets.DB_OWNER_PASSWORD,
    'postgres:16',
  ]);
  for (let n = 0; ; n++) {
    try {
      docker(['exec', container, 'pg_isready', '-h', host, '-U', 'postgres']);
      break;
    } catch (e) {
      if (n > 60) {
        throw e;
      }

      await wait(300);
    }
  }

  const sql = [
    'exec',
    '-i',
    container,
    'psql',
    '-X',
    '-qAt',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
  ];
  docker(sql, 'CREATE DATABASE schedule_app;');
  docker(
    [...sql, '-d', 'schedule_app'],
    plan('b', secrets) +
      `
        UPDATE timetable.academic_term
        SET
          starts_on = date_trunc('week', now() AT TIME ZONE 'Europe/Minsk')::date,
          ends_on = date_trunc('week', now() AT TIME ZONE 'Europe/Minsk')::date + 100;

        UPDATE timetable.user_account
        SET
          must_change_password = false
        WHERE
          login <> 'student1';
      `,
  );
  const options = {
    host,
    port: Number(docker(['port', container, '5432/tcp']).split(':').at(-1)),
    database: 'schedule_app',
    max: 4,
  };
  worker = new Database({
    ...options,
    user: 'timetable_worker',
    password: secrets.DB_WORKER_PASSWORD,
  });
  const server = createServer().listen(0, host);
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  const origin = 'http://' + host + ':' + port;
  api = createApi({
    database: new Database({
      ...options,
      user: 'timetable_api',
      password: secrets.DB_API_PASSWORD,
    }),
    config: {
      origin,
      secureCookie: false,
      sessionTtlSeconds: 3600,
      loginLimit: 50,
      loginWindowMs: 60_000,
    },
  });
  registerAssets(api);
  await api.listen({ host, port });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    locale: 'ru-RU',
  });
  const p = await context.newPage();
  p.setDefaultTimeout(6500);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('dialog', (d) => d.accept());
  p.on('response', (r) => {
    if (r.status() >= 400 && r.status() !== 401) {
      console.log(r.status(), r.url());
    }
  });
  const click = (text) => p.getByText(text, { exact: true }).first().click();
  const visible = (s) => p.locator(s).first().waitFor();
  const link = (text) => p.locator('nav').getByText(text, { exact: true }).click();
  const fill = (name, v) => p.locator('[name="' + name + '"]').fill(v);

  async function login(name, pw) {
    await fill('login', name);
    await fill('password', pw);
    await click('Войти');
  }

  await p.goto(origin);
  await login('student1', secrets.STUDENT_PASSWORD);
  await visible('[name=next]');
  const next = generate().ADMIN_PASSWORD;
  await fill('password', secrets.STUDENT_PASSWORD);
  await fill('next', next);
  await fill('repeat', next);
  await click('Сменить пароль');
  await login('student1', next);
  await visible('.calendar');
  await p.getByText('Расписание ещё не опубликовано', { exact: true }).waitFor();
  await click('Выйти');
  console.log('Смена временного пароля и повторный вход OK');
  await login('admin', secrets.ADMIN_PASSWORD);
  await click('Добавить');
  await fill('name', 'Г-ТЕСТ');
  await fill('course', '2');
  await fill('specialty', 'Тестирование');
  await click('Сохранить');
  await p.getByRole('cell', { name: 'Г-ТЕСТ', exact: true }).waitFor();
  await p.locator('tr').filter({ hasText: 'Г-ТЕСТ' }).getByText('Открыть').click();
  await click('Удалить');
  await p.getByRole('cell', { name: 'Г-ТЕСТ', exact: true }).waitFor({ state: 'detached' });
  await click('Выйти');
  console.log('Создание и удаление группы OK');
  await login('dispatcher', secrets.DISPATCHER_PASSWORD);
  await click('Новый черновик');
  await click('Занятие');
  const first = await p.locator('input[name=date]').getAttribute('min');
  const second = await context.newPage();
  second.setDefaultTimeout(6500);
  await second.goto(p.url());
  await second.getByRole('button', { name: 'Занятие', exact: true }).click();
  await second.fill('input[name=date]', first);
  await second.selectOption('[name=roomId]', '2');
  await second.selectOption('[name=slotId]', '3');
  await fill('date', first);
  await p.selectOption('[name=roomId]', '2');
  await click('Свободные аудитории');
  await click('Проверить');
  await p.getByText('Свободно', { exact: false }).first().waitFor();
  await click('Сохранить');
  await visible('td button');
  const [stale] = await Promise.all([
    second.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/entries')),
    second.getByRole('button', { name: 'Сохранить', exact: true }).click(),
  ]);
  assert.equal(stale.status(), 412);
  await second.getByRole('alert').waitFor();
  assert.equal(await second.inputValue('input[name=date]'), first);
  assert.equal(await second.inputValue('[name=slotId]'), '3');
  assert.equal(await second.inputValue('[name=roomId]'), '2');
  await second.close();
  console.log('T31. Устаревшая вкладка получила 412, дата, пара и аудитория сохранены OK');
  await link('Генерация');
  await visible('.choices input');
  for (const checkbox of await p.locator('.choices input').all()) {
    await checkbox.check();
  }

  await click('Проверить');
  await click('Сформировать');
  await visible('progress');
  assert(await runOne(worker));
  await p.getByText(/Назначено 30 из 30/).waitFor();
  console.log('Редактор, поиск аудиторий и генерация 30 пар OK');
  await link('Публикация');
  await visible('.choices>div:nth-child(4) input:enabled');
  for (const checkbox of await p.locator('.choices input:enabled').all()) {
    await checkbox.check();
  }

  await click('Проверить');
  await p.getByText('Можно публиковать', { exact: true }).waitFor();
  await click('Опубликовать');
  await click('Открыть расписание');
  await click('Семестр');
  await p
    .locator('.month button')
    .filter({ has: p.locator('small', { hasText: /[1-9]/ }) })
    .first()
    .click();
  await visible('.agenda .lesson');
  const selectedDate = new URL(p.url()).searchParams.get('date');
  assert(selectedDate);
  const dayUrl = origin + '/calendar?view=day&date=' + selectedDate;
  const sunday = new Date(Date.parse(first) + 6 * 86400000).toISOString().slice(0, 10);
  await p.goto(origin + '/calendar?view=day&date=' + sunday);
  await p.getByText('На этот день занятий нет', { exact: true }).waitFor();
  assert.equal(await p.locator('.calendar .empty').count(), 1);
  await p.goto(dayUrl + '&q=НетТакойДисциплины');
  await p.getByText('По выбранным условиям занятий нет', { exact: true }).waitFor();
  assert.equal(await p.locator('.calendar .empty').count(), 1);
  await click('Сбросить фильтры');
  await visible('.agenda .lesson');
  await p.route('**/api/v1/calendar?*', (route) => route.abort(), { times: 1 });
  await p.goto(origin + '/calendar?view=week&facultyId=3&course=2&date=' + selectedDate);
  await p.getByText(/Не удалось связаться с сервером/).waitFor();
  await click('Повторить');
  await visible('.week .lesson');
  console.log('T08. До публикации, свободный день, пустой поиск и повтор после сбоя OK');
  const weekUrl = p.url();
  const desktopCards = await p.locator('.week .lesson').allTextContents();
  await p.setViewportSize({ width: 360, height: 800 });
  const mobileCard = p.locator('.mobileWeek .lesson').first();
  await mobileCard.waitFor();
  const cardText = await mobileCard.textContent();
  assert(desktopCards.includes(cardText));
  assert.equal(p.url(), weekUrl);
  await mobileCard.click();
  await visible('dialog form');
  const lessonUrl = p.url();
  await p.keyboard.press('Escape');
  await p.waitForURL(weekUrl);
  await click('Экспорт');
  for (const [label, ext] of [
    ['Скачать PDF', 'pdf'],
    ['Скачать Excel', 'xlsx'],
  ]) {
    const [download] = await Promise.all([p.waitForEvent('download'), click(label)]);
    assert(download.suggestedFilename().endsWith('.' + ext));
    assert.equal(await download.failure(), null);
  }

  assert(
    await p.evaluate(
      () =>
        document.querySelector('dialog').scrollWidth <=
        document.querySelector('dialog').clientWidth,
    ),
  );
  await p.keyboard.press('Escape');
  await p.locator('dialog').waitFor({ state: 'detached' });
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= 360));
  await p.keyboard.press('Escape');
  await p.setViewportSize({ width: 1280, height: 820 });
  const card = p.locator('.week .lesson').filter({ hasText: cardText }).first();
  await p.keyboard.press('Tab');
  await card.focus();
  assert(
    await card.evaluate(
      (el) => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none',
    ),
  );
  await p.keyboard.press('Enter');
  await visible('dialog form');
  assert.equal(p.url(), lessonUrl);
  await p.keyboard.press('Escape');
  await p.waitForURL(weekUrl);
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= 1280));
  console.log('T30. Неделя, те же фильтры и карточка, видимый фокус на 1280 px OK');
  await p.route('**/calendar/export?*', (route) => route.fulfill({ status: 409 }), { times: 1 });
  await p.getByRole('button', { name: 'Экспорт' }).press('Enter');
  await p.getByRole('button', { name: 'Скачать PDF' }).press('Enter');
  await click('Обновить календарь');
  await p.locator('dialog').waitFor({ state: 'detached' });
  console.log('Экспорт PDF и XLSX на 360 px, обновление после 409 с клавиатуры OK');
  await link('Журнал');
  await visible('table');
  assert.equal(await p.locator('tbody tr').count(), 4);
  await click('Выйти');
  console.log('Совместная публикация, карточка на 360 px и журнал OK');
  await login('teacher1', secrets.TEACHER_PASSWORD);
  await link('Недоступность');
  await fill('date', first);
  await p.selectOption('[name=slotId]', '5');
  await click('Добавить');
  await click('Снять');
  await p.getByText('Снять', { exact: true }).waitFor({ state: 'detached' });
  await link('Моя нагрузка');
  await visible('table');
  assert.deepEqual(errors, []);
  console.log('Недоступность и нагрузка преподавателя OK');
} finally {
  await browser?.close();
  await api?.close();
  await worker?.close();
  if (container) {
    docker(['rm', '-f', container]);
  }
}
