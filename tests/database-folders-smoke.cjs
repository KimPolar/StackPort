const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { withSecondDesktopInstance } = require('./desktop-instance.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
assert.ok(root && path.isAbsolute(root));
const name = label => ({ name: label, exact: true });

async function verify(page) {
  const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const project = await invoke('create_project', { name: '연결 폴더 검증' });
  const projectId = project.id;
  const file = path.join(root, 'local.sqlite');
  const fixture = new DatabaseSync(file);
  fixture.exec('CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (17);');
  fixture.close();
  const sqlite = await invoke('create_sqlite_profile', { projectId, name: '원본 파일', path: file, environment: 'DEV' });
  const base = { host: 'localhost', username: 'fixture', environment: 'DEV', ca_path: null };
  const definition = [
    ['postgres', 'postgres', 'PostgreSQL', '분석 서버', { ...base, port: 5432, database: 'metrics' }],
    ['mysql', 'mysql', 'MySQL', '주문 서버', { ...base, port: 3306, database: 'orders', tls: true,
      client_certificate_path: null, client_key_path: null }],
    ['mysql', 'mysql', 'MySQL', 'MariaDB 배송 서버', { ...base, port: 3307, database: 'delivery', tls: true,
      client_certificate_path: null, client_key_path: null }],
    ['redis', 'redis', 'Redis', '캐시 서버', { ...base, port: 6379, database: 0, tls: true }],
    ['mongodb', 'mongo', 'MongoDB', '문서 서버', { uri: 'mongodb://localhost:27017/fixture?directConnection=true',
      username: 'fixture', auth_database: null, environment: 'DEV', tls: true, ca_path: null }],
    ['sql_server', 'sql_server', 'SQL Server', '회계 서버', { ...base, port: 1433, database: 'ledger', authentication: 'sql_login', encryption: 'required' }],
    ['oracle', 'oracle', 'Oracle Database', '재고 서버', { ...base, port: 1521, target: 'service_name', service: 'fixture', transport: 'tcps' }],
    ['snowflake', 'snowflake', 'Snowflake', '웨어하우스', { host: 'org-fixture', database: 'FIXTURE',
      warehouse: null, role: null, auth: 'pat', environment: 'DEV' }],
  ];
  const entries = [{ engine: 'sqlite', id: sqlite.id, label: '원본 파일 DEV', title: '원본 파일' }];
  for (const [engine, command, label, title, settings] of definition) {
    const profile = await invoke(`create_${command}_profile`, { projectId, input: { ...settings, name: title } });
    entries.push({ engine, id: profile.id, revision: profile.revision, title, label: `${label} ${title} 열기` });
  }
  const state = (id = projectId) => invoke('list_database_folders', { projectId: id });
  await page.reload();
  const projectSelect = page.getByLabel('프로젝트', { exact: true });
  await projectSelect.selectOption(projectId);
  const explorer = page.getByRole('complementary', name('작업 공간 탐색기'));
  const button = label => explorer.getByRole('button', name(label));
  const group = label => explorer.getByRole('group', name(`${label} 폴더 내용`));
  const connection = explorer.getByRole('button', name('원본 파일 DEV'));
  await connection.click();
  const create = page.getByRole('dialog', name('연결 폴더 만들기'));
  const edit = page.getByRole('dialog', name('연결 폴더 설정'));
  const move = page.getByRole('dialog', name('연결을 폴더로 이동'));
  const createFolder = async label => {
    await create.getByLabel('폴더 이름').fill(label);
    await create.getByRole('button', name('폴더 만들기')).click();
    await create.waitFor({ state: 'detached' });
    await button(`${label} 폴더`).waitFor();
  };

  await button('연결 폴더 만들기').click();
  await createFolder('서비스');
  await button('서비스 폴더 설정').click();
  await edit.getByRole('button', name('하위 폴더 만들기')).click();
  assert.equal(await create.getByLabel('상위 폴더').locator('option:checked').textContent(), '서비스');
  await createFolder('검증 환경');
  await button('연결 폴더 만들기').click();
  await createFolder('운영');
  await button('서비스 폴더').click();

  for (const entry of entries) {
    const actions = button(entry.label).locator('..').getByRole('button', { name: /연결 작업$/ });
    await actions.press('Enter');
    assert.equal(await actions.getAttribute('aria-expanded'), 'true');
    await button(`${entry.title} 연결을 폴더로 이동`).click();
    await move.getByLabel('이동할 폴더').selectOption({ label: '서비스 / 검증 환경' });
    await move.getByRole('button', name('연결 이동')).click();
    await move.waitFor({ state: 'detached' });
    await group('검증 환경').getByRole('button', name(entry.label)).waitFor();
  }
  assert.equal(await connection.getAttribute('aria-current'), 'true');
  assert.equal(await button('서비스 폴더').getAttribute('aria-description'), `연결 ${entries.length}개`);
  const firstState = await state();
  const folderId = firstState.folders.find(folder => folder.name === '검증 환경').id;
  assert.deepEqual(firstState.placements.map(item => item.engine).sort(), entries.map(entry => entry.engine).sort());
  assert.ok(firstState.placements.every(item => item.folder_id === folderId));
  const deletePreview = await invoke('preview_connection_delete', {
    projectId, targets: entries.map(({ engine, id }) => ({ kind: 'database', engine, id })),
  });
  assert.deepEqual(deletePreview.items.map(item => item.target.id), entries.map(entry => entry.id));
  assert.ok(deletePreview.items.every(item => item.name && item.environment === 'DEV'));

  await button('서비스 폴더').click();
  assert.equal(await button('서비스 폴더').getAttribute('aria-expanded'), 'false');
  await connection.waitFor({ state: 'hidden' });
  await explorer.getByRole('searchbox', name('탐색기 검색')).fill('검증 환경');
  await group('검증 환경').getByRole('button', name('MySQL 주문 서버 열기')).waitFor();
  await button('탐색기 검색 지우기').click();
  await connection.waitFor({ state: 'hidden' });
  await button('서비스 폴더').click();
  await connection.waitFor();
  const favoriteScopes = explorer.getByRole('group', name('즐겨찾기 범위'));
  const favorite = (scope, entry) => button(`${scope} 즐겨찾기 ${entry.title} 열기`);
  const favoriteFolder = (scope, title) => favorite(scope, { title: title + ' 폴더' });
  const databaseGroup = button('데이터베이스 연결 목록');
  const filter = explorer.getByRole('searchbox', name('탐색기 검색'));
  const palette = page.getByRole('dialog', name('명령 팔레트'));
  const paletteSearch = palette.getByRole('combobox', name('명령 검색'));
  const openPalette = async query => {
    await page.keyboard.press('Control+Shift+P');
    await paletteSearch.fill(query);
  };
  const favoriteButton = async (entry, scope) => {
    const actions = button(entry.label).locator('..').getByRole('button', { name: /연결 작업$/ });
    if (await actions.getAttribute('aria-expanded') !== 'true') await actions.press('Enter');
    return button(`${entry.title} ${scope} 즐겨찾기`);
  };
  const redis = entries.find(entry => entry.engine === 'redis');
  await (await favoriteButton(redis, '개인')).click();
  await favorite('개인', redis).waitFor();
  await button('서비스 폴더 개인 즐겨찾기').click();
  await favoriteFolder('개인', '서비스').waitFor();
  await favoriteScopes.getByRole('button', name('프로젝트')).click();
  await favorite('개인', redis).waitFor({ state: 'hidden' });
  await favoriteFolder('개인', '서비스').waitFor({ state: 'hidden' });
  await button('검증 환경 폴더 프로젝트 즐겨찾기').click();
  await favoriteFolder('프로젝트', '검증 환경').waitFor();
  await button('검증 환경 폴더').click();
  await button('서비스 폴더').click();
  await databaseGroup.click();
  assert.equal(await databaseGroup.getAttribute('aria-expanded'), 'false');
  await favoriteFolder('프로젝트', '검증 환경').press('Enter');
  await group('검증 환경').getByRole('button', name('MySQL 주문 서버 열기')).waitFor();
  await button('검증 환경 폴더').and(explorer.locator(':focus')).waitFor();
  assert.equal(await databaseGroup.getAttribute('aria-expanded'), 'true');
  await filter.fill('프로젝트 서비스 검증 환경');
  await favoriteFolder('프로젝트', '검증 환경').click();
  assert.equal(await filter.inputValue(), '');
  await openPalette('집중 모드 켜기');
  await paletteSearch.press('Enter');
  await explorer.waitFor({ state: 'hidden' });
  await openPalette('프로젝트 즐겨찾기 서비스 검증 환경');
  await palette.getByRole('option', { name: /검증 환경 폴더.*서비스 \/ 검증 환경/ }).waitFor();
  await paletteSearch.press('Enter');
  await button('검증 환경 폴더').and(explorer.locator(':focus')).waitFor();
  for (const entry of entries) {
    await (await favoriteButton(entry, '프로젝트')).click();
    await favorite('프로젝트', entry).waitFor();
  }
  for (const entry of entries) {
    await favorite('프로젝트', entry).click();
    await button(entry.label).and(explorer.locator('[aria-current="true"]')).waitFor();
    assert.equal(await button(entry.label).getAttribute('aria-current'), 'true');
  }
  await openPalette('개인 프로젝트 캐시 서버');
  const redisShortcut = palette.getByRole('option', { name: /캐시 서버.*개인.*프로젝트.*Redis/ });
  await redisShortcut.waitFor();
  assert.equal(await palette.getByRole('option').count(), 1);
  await paletteSearch.press('Enter');
  await button(redis.label).and(explorer.locator('[aria-current="true"]')).waitFor();
  await openPalette('');
  await palette.getByRole('option', { name: /캐시 서버/, selected: true }).waitFor();
  await paletteSearch.fill(file);
  await palette.getByText(/일치하는 명령이 없습니다/).waitFor();
  await paletteSearch.press('Escape');
  await palette.waitFor({ state: 'detached' });
  await filter.fill('MariaDB 배송 서버');
  await favorite('프로젝트', entries.find(entry => entry.title === 'MariaDB 배송 서버')).waitFor();
  await favorite('프로젝트', redis).waitFor({ state: 'hidden' });
  await button('탐색기 검색 지우기').click();
  await explorer.screenshot({ path: path.join(root, 'database-folders.png') });

  await button('검증 환경 폴더 설정').click();
  await edit.getByLabel('폴더 이름').fill('서버 점검');
  await edit.getByLabel('상위 폴더').selectOption({ label: '운영' });
  await edit.getByRole('button', name('저장')).click();
  await group('운영').getByRole('group', name('서버 점검 폴더 내용')).waitFor();
  assert.match(await favoriteFolder('프로젝트', '서버 점검').getAttribute('aria-description'), /운영 \/ 서버 점검/);
  await page.reload();
  await projectSelect.selectOption(projectId);
  await group('운영').getByRole('button', name('Snowflake 웨어하우스 열기')).waitFor();
  await favorite('개인', redis).waitFor();
  await favoriteFolder('개인', '서비스').waitFor();
  await favoriteScopes.getByRole('button', name('프로젝트')).click();
  await favorite('프로젝트', entries.at(-1)).waitFor();
  await favoriteFolder('프로젝트', '서버 점검').waitFor();
  await button('서버 점검 폴더 프로젝트 즐겨찾기 해제').click();
  await favoriteFolder('프로젝트', '서버 점검').waitFor({ state: 'detached' });
  await group('운영').getByRole('group', name('서버 점검 폴더 내용')).waitFor();
  await button('서버 점검 폴더 프로젝트 즐겨찾기').click();
  await favoriteFolder('프로젝트', '서버 점검').waitFor();

  const duplicate = await invoke('duplicate_project', { source: projectId, name: '폴더 복제 검증' });
  await withSecondDesktopInstance(root, async command => {
    const original = await command('list_database_folders', { projectId });
    const copy = await command('list_database_folders', { projectId: duplicate.id });
    assert.equal(original.placements.length, entries.length);
    assert.equal(copy.placements.length, entries.length);
    assert.ok(copy.placements.every(item => !original.placements.some(other => other.profile_id === item.profile_id)));
    assert.deepEqual(copy.folders.map(item => item.name).sort(), ['서비스', '서버 점검', '운영'].sort());
    const parent = copy.folders.find(item => item.name === '운영');
    const child = copy.folders.find(item => item.name === '서버 점검');
    assert.equal(child.parent_id, parent.id);
    assert.ok(copy.placements.every(item => item.folder_id === child.id));
    const originalFavorites = await command('list_workspace_favorites', { projectId });
    const copiedFavorites = await command('list_workspace_favorites', { projectId: duplicate.id });
    assert.equal(originalFavorites.filter(item => item.scope === 'personal').length, 2);
    assert.equal(copiedFavorites.length, entries.length + 1);
    assert.ok(copiedFavorites.every(item => item.scope === 'project'));
    const copiedFolder = copiedFavorites.find(item => item.target.kind === 'database_folder');
    assert.equal(copiedFolder.target.folder_id, child.id);
    assert.notEqual(copiedFolder.target.folder_id, folderId);
    assert.ok(copiedFavorites.filter(item => item !== copiedFolder).every(item =>
      copy.placements.some(placement => placement.engine === item.target.kind && placement.profile_id === item.target.profile_id)));
    await assert.rejects(command('set_workspace_favorite', { projectId: duplicate.id, scope: 'project', present: true,
      target: { kind: 'database_folder', folder_id: folderId } }), /즐겨찾기 대상 폴더/);
    const mongodb = entries.find(entry => entry.engine === 'mongodb');
    const pin = (destination, kind) => command('set_workspace_favorite', { projectId: destination,
      scope: 'personal', present: true, target: { kind, profile_id: mongodb.id } });
    await assert.rejects(pin(duplicate.id, 'mongodb'), /이 프로젝트의/);
    await assert.rejects(pin(projectId, 'sql_server'), /이 프로젝트의/);
  });

  await button('운영 폴더 설정').click();
  await edit.getByRole('button', name('폴더 삭제…')).click();
  const removal = page.getByRole('alertdialog', name('연결 폴더 삭제'));
  await removal.getByRole('button', name('취소')).click();
  await edit.getByRole('button', name('폴더 삭제…')).click();
  await removal.getByRole('button', name('폴더 삭제')).click();
  await removal.waitFor({ state: 'detached' });
  await button('운영 폴더').waitFor({ state: 'detached' });
  await favoriteFolder('프로젝트', '서버 점검').waitFor({ state: 'detached' });
  const remaining = await invoke('list_workspace_favorites', { projectId });
  assert.equal(remaining.filter(item => item.target.kind === 'database_folder').length, 1);
  assert.equal(remaining.find(item => item.target.kind === 'database_folder').scope, 'personal');
  assert.equal((await state()).placements.length, 0);
  for (const entry of entries) await button(entry.label).waitFor();
  assert.equal(await button('데이터베이스 연결 목록').getAttribute('aria-description'), `연결 ${entries.length}개`);
  assert.equal((await state(duplicate.id)).placements.length, entries.length);
  await invoke('delete_redis_profile', { id: redis.id, revision: redis.revision });
  assert.ok(!(await invoke('list_workspace_favorites', { projectId })).some(item => item.target.profile_id === redis.id));
  const targets = entries.filter(entry => entry.id !== redis.id).map(({ engine, id }) => ({ kind: 'database', engine, id }));
  const review = await invoke('preview_connection_delete', { projectId, targets });
  const results = await invoke('delete_reviewed_connections', { projectId, targets, fingerprint: review.fingerprint });
  assert.deepEqual(results, targets.map(target => ({ target, error: null })));
  assert.deepEqual(await invoke('list_database_exchange_candidates', { projectId }), []);
  assert.equal((await state(duplicate.id)).placements.length, entries.length);
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    await verify(browser.contexts()[0].pages()[0]);
    console.log('Windows database folders, favorites, and palette passed: all profile types, project copy, and reviewed deletion of original connections.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
