// SP-UI-002 / SP-UI-006. Use an isolated StackPort WebView2 and saved profiles only.
const assert = require('node:assert/strict');
const path = require('node:path');
const { runDatabaseWorkspace } = require('./database-workspace.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const named = name => ({ name, exact: true });

async function seed(invoke) {
  const { id: projectId } = await invoke('create_project', { name: '주문 서비스' });
  const { id: otherId } = await invoke('create_project', { name: '고객 지원' });
  const base = { host: 'localhost', username: 'fixture', ca_path: null };
  const folder = (name, parentId = null) => invoke('create_database_folder', { projectId, parentId, name });
  const place = (engine, profile, parent) => invoke('move_database_connection', {
    projectId, engine, profileId: profile.id, previousFolderId: null, folderId: parent.id,
  });
  const service = await folder('서비스');
  const store = await folder('거래 기록', service.id);
  const cache = await folder('캐시');
  await invoke('set_workspace_favorite', { projectId, scope: 'personal', present: true,
    target: { kind: 'database_folder', folder_id: cache.id } });
  for (const [name, environment] of [['주문 조회', 'DEV'], ['주문 원장', 'PROD']]) {
    const profile = await invoke('create_postgres_profile', { projectId, input: {
      ...base, name, environment, port: 5432, database: 'orders',
    } });
    await place('postgres', profile, store);
  }
  const redis = (projectId, name, environment) => invoke('create_redis_profile', { projectId, input: {
    ...base, name, environment, port: 6379, database: 0, tls: true,
  } });
  await place('redis', await redis(projectId, '주문 세션', 'PROD'), cache);
  await redis(otherId, '문의 세션', 'DEV');
  await invoke('create_mysql_profile', { projectId, input: {
    ...base, name: '결제 내역', environment: 'STAGING', port: 3306, database: 'payment', tls: true,
    client_certificate_path: null, client_key_path: null,
  } });
  await invoke('create_ssh_profile', { projectId, input: {
    name: '배포 서버', host: 'localhost', port: 22, username: 'fixture', environment: 'DEV',
  } });
  return { projectId, otherId };
}

async function verify(page, invoke) {
  const { projectId, otherId } = await seed(invoke);
  const layout = () => invoke('list_database_folders', { projectId });
  const original = await layout();
  await page.reload();
  const projects = page.locator('#project-select');
  await projects.selectOption(projectId);
  const explorer = page.getByRole('complementary', named('작업 공간 탐색기'));
  const button = name => explorer.getByRole('button', named(name));
  const search = explorer.getByRole('searchbox', named('탐색기 검색'));
  const databases = explorer.locator('#explorer-databases');
  const rows = databases.locator('.profile-row:visible');
  const controls = databases.getByRole('group', named('데이터베이스 연결 필터'));
  const engine = controls.getByRole('combobox', named('엔진 필터'));
  const environment = controls.getByRole('combobox', named('환경 필터'));
  const clear = button('데이터베이스 필터 지우기');
  const service = button('서비스 폴더');
  const favorite = button('개인 즐겨찾기 캐시 폴더 열기');
  const ledger = databases.getByRole('group', named('거래 기록 폴더 내용'));
  const match = ledger.getByRole('button', named('PostgreSQL 주문 원장 열기'));
  const screenshot = async name => {
    assert.ok(await controls.evaluate(group => group.scrollWidth <= group.clientWidth + 1));
    await explorer.screenshot({ path: path.join(root, name + '.png') });
  };

  await match.waitFor();
  await button('Redis 주문 세션 열기').waitFor();
  await button('MySQL 결제 내역 열기').waitFor();
  await button('SSH 배포 서버 연결').waitFor();
  await favorite.waitFor();
  assert.equal(await rows.count(), 4);
  assert.deepEqual(await engine.locator('option').evaluateAll(items => items.map(item => item.value).sort()),
    ['', 'mysql', 'postgres', 'redis']);
  assert.equal(await clear.count(), 0);
  await screenshot('database-explorer');

  // A hidden match reveals its ancestors without permanently opening them.
  await service.click();
  await match.waitFor({ state: 'hidden' });
  await engine.selectOption('postgres');
  await match.waitFor();
  assert.equal(await rows.count(), 2);
  assert.equal(await button('캐시 폴더').count(), 0);
  await environment.selectOption('PROD');
  await match.waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await service.getAttribute('aria-description'), '연결 1개');
  assert.ok(await button('SSH 배포 서버 연결').isVisible());
  assert.ok(await favorite.isVisible());
  await screenshot('database-explorer-filtered');
  await clear.press('Enter');
  await engine.and(page.locator(':focus')).waitFor();
  await match.waitFor({ state: 'hidden' });
  assert.equal(await service.getAttribute('aria-expanded'), 'false');
  await service.click();

  // Empty combinations must remain recoverable even when a text search is active.
  await engine.selectOption('mysql');
  await environment.selectOption('PROD');
  const empty = databases.getByText('조건에 맞는 연결이 없습니다.', { exact: true });
  await empty.waitFor();
  assert.equal(await rows.count(), 0);
  await search.fill('주문');
  await empty.waitFor();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await screenshot('database-explorer-empty-dark');
  await clear.click();
  assert.equal(await search.inputValue(), '주문');
  await match.waitFor();
  assert.equal(await rows.count(), 3);

  // Batch selection must not silently include profiles excluded by either dropdown.
  await environment.selectOption('PROD');
  await engine.selectOption('postgres');
  await explorer.locator('.explorer-search-status').filter({ hasText: /연결 1개/ }).waitFor();
  await button('여러 연결 선택').click();
  await button('DB 결과 선택').click();
  const batch = explorer.getByRole('group', named('선택한 연결 작업'));
  await batch.getByText('연결 1개 선택', { exact: true }).waitFor();
  await button('탐색기 검색 지우기').click();
  await engine.selectOption('redis');
  await button('DB 결과 선택').click();
  await batch.getByText('연결 2개 선택', { exact: true }).waitFor();
  const exclude = button('숨긴 연결만 선택 해제');
  await batch.getByText('필터로 숨긴 연결 1개 포함', { exact: true }).waitFor();
  await screenshot('database-explorer-selected');
  await clear.click();
  assert.equal(await exclude.count(), 0);
  assert.equal(await rows.count(), 4);
  assert.ok(await ledger.getByRole('checkbox', named('PostgreSQL 주문 원장 선택')).isChecked());
  assert.ok(await databases.getByRole('checkbox', named('Redis 주문 세션 선택')).isChecked());
  assert.equal(await explorer.getByRole('checkbox', { checked: true }).count(), 2);
  await explorer.getByRole('checkbox', named('SSH 배포 서버 선택')).check();
  await engine.selectOption('postgres');
  await exclude.press('Enter');
  await batch.getByText('연결 2개 선택', { exact: true }).waitFor();
  await search.and(page.locator(':focus')).waitFor();
  await clear.click();
  assert.ok(await explorer.getByRole('checkbox', named('SSH 배포 서버 선택')).isChecked());
  assert.ok(await ledger.getByRole('checkbox', named('PostgreSQL 주문 원장 선택')).isChecked());
  assert.ok(!await databases.getByRole('checkbox', named('Redis 주문 세션 선택')).isChecked());
  await button('여러 연결 선택').click();

  // Opening a folder via Favorites must reveal it even when its only profile was excluded.
  await engine.selectOption('postgres');
  await favorite.click();
  await button('캐시 폴더').and(page.locator(':focus')).waitFor();
  await button('Redis 주문 세션 열기').waitFor();
  assert.equal(await engine.inputValue(), '');

  await engine.selectOption('postgres');
  await environment.selectOption('PROD');
  await projects.selectOption(otherId);
  await button('Redis 문의 세션 열기').waitFor();
  assert.equal(await controls.count(), 0, 'One engine and one environment need no filters');
  await projects.selectOption(projectId);
  await match.waitFor();
  await rows.nth(3).waitFor();
  assert.equal(await engine.inputValue(), '');
  assert.equal(await environment.inputValue(), '');
  assert.equal(await rows.count(), 4);
  assert.deepEqual(await layout(), original);
  assert.equal(await page.locator('dialog[open]').count(), 0);
}

runDatabaseWorkspace(verify)
  .then(() => console.log('Database explorer filters passed including nested folders, search, selection and project isolation.'))
  .catch(error => { console.error(error); process.exitCode = 1; });
