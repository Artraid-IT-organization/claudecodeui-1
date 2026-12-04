import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Регрессия 30.11.26 (инцидент «у гостя пустой сайдбар, у владельца чужие чаты»):
 * devin-строки веб-чатов получали account_dir владельца площадки (хранилище Devin
 * машинно-глобальное), и видимость по аккаунту прятала чат от его автора-гостя,
 * а владельцу сваливала в ленту все чаты сотрудников. Видимость Codex/Devin теперь
 * строится по авторству (initiated_by_user_id), а не по account_dir.
 */
process.env.OPEN_REGISTRATION = 'true';
process.env.PLATFORM_OWNER_WEB_USER_IDS = '1';

const dbDir = await mkdtemp(path.join(os.tmpdir(), 'devin-visibility-db-'));
process.env.DATABASE_PATH = path.join(dbDir, 'auth.db');

const { initializeDatabase, closeConnection, sessionsDb, getConnection } = await import('@/modules/database/index.js');
const { runWithRequestRuntimeContext } = await import('@/shared/request-context.js');

await initializeDatabase();

const OWNER_DIR = path.join(dbDir, 'owner-claude');
const GUEST_DIR = path.join(dbDir, 'guest-107');
const OTHER_GUEST_DIR = path.join(dbDir, 'guest-105');

function asOwner<T>(fn: () => T): T {
  return runWithRequestRuntimeContext(
    { userId: 1, claudeConfigDir: OWNER_DIR, workspaceRoot: path.join(dbDir, 'ws-1') },
    fn,
  );
}
function asGuest<T>(fn: () => T): T {
  return runWithRequestRuntimeContext(
    { userId: 107, claudeConfigDir: GUEST_DIR, workspaceRoot: path.join(dbDir, 'ws-107') },
    fn,
  );
}
function asOtherGuest<T>(fn: () => T): T {
  return runWithRequestRuntimeContext(
    { userId: 105, claudeConfigDir: OTHER_GUEST_DIR, workspaceRoot: path.join(dbDir, 'ws-105') },
    fn,
  );
}

const ids = (page: { sessions: Array<{ session_id: string }> }) => page.sessions.map((s) => s.session_id);
const devinFeed = (vis: 'shared-codex' | 'hide-codex') => ids(sessionsDb.getRecentSessionsPage(50, 0, undefined, 'devin', vis));

test.after(async () => {
  closeConnection();
  await rm(dbDir, { recursive: true, force: true });
});

test('гостевой devin-чат: виден автору даже со штампом чужого account_dir, невиден владельцу и чужому гостю', () => {
  // Веб-чат гостя: строка рождается через createAppSession в контексте гостя.
  asGuest(() => sessionsDb.createAppSession('guest-devin-chat', 'devin', '/ws/work'));
  const before = sessionsDb.getSessionById('guest-devin-chat');
  assert.equal(before?.initiated_by_user_id, 107);

  // Боевой дефект: синхронизатор штамповал каталог владельца поверх NULL.
  getConnection().prepare('UPDATE sessions SET account_dir = ? WHERE session_id = ?')
    .run(OWNER_DIR, 'guest-devin-chat');

  // Автор видит свой чат несмотря на чужой штамп account_dir.
  assert.ok(asGuest(() => devinFeed('hide-codex')).includes('guest-devin-chat'),
    'автор-гость не видит свой devin-чат — баг пустого сайдбара на месте');
  // Чужой гость его не видит.
  assert.ok(!asOtherGuest(() => devinFeed('hide-codex')).includes('guest-devin-chat'));
  // Владелец его не видит — чаты сотрудников не свалка в его ленте.
  assert.ok(!asOwner(() => devinFeed('shared-codex')).includes('guest-devin-chat'),
    'владелец видит чужой devin-чат — свалка в ленте владельца на месте');
});

test('devin-чат владельца виден ему и невиден гостю', () => {
  asOwner(() => sessionsDb.createAppSession('owner-devin-chat', 'devin', '/ws/work'));

  assert.ok(asOwner(() => devinFeed('shared-codex')).includes('owner-devin-chat'));
  assert.ok(!asGuest(() => devinFeed('hide-codex')).includes('owner-devin-chat'));
});

test('безавторская хостовая devin-строка (CLI): видна владельцу, невидна гостю', () => {
  sessionsDb.createSession('cli-devin', 'devin', '/ws/work', 'CLI', undefined, undefined, null, undefined, {
    accountDir: null,
    origin: 'terminal',
  });

  assert.ok(asOwner(() => devinFeed('shared-codex')).includes('cli-devin'));
  assert.ok(!asGuest(() => devinFeed('hide-codex')).includes('cli-devin'));
});

test('claude-чаты по-прежнему разведены по аккаунту, а не по авторству', () => {
  sessionsDb.createSession('claude-owner', 'claude', '/ws/work', 'C', undefined, undefined, null, undefined, {
    accountDir: OWNER_DIR, origin: 'web',
  });
  const feedOf = (vis: 'shared-codex' | 'hide-codex') =>
    ids(sessionsDb.getRecentSessionsPage(50, 0, undefined, 'claude', vis));

  assert.ok(asOwner(() => feedOf('shared-codex')).includes('claude-owner'));
  assert.ok(!asGuest(() => feedOf('hide-codex')).includes('claude-owner'));
});
