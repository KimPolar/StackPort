/* Run against an isolated Windows StackPort instance with WebView2 CDP enabled. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const named = name => ({ name, exact: true });

async function main() {
  const root = process.env.STACKPORT_TEST_ROOT;
  const data = process.env.STACKPORT_DATA_DIR;
  assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep));
  const file = path.join(root, 'virtual-groups.sqlite');
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES ('그룹에서 조회');");
  db.close();

  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts()[0].pages()[0];
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const invoke = (command, args) => page.evaluate(
      ({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
    const { id: projectId } = await invoke('create_project', { name: '가상 그룹 검사' });
    const profile = await invoke('create_sqlite_profile', { projectId, name: '상품 연결', path: file, environment: 'DEV' });
    const postgres = await invoke('create_postgres_profile', { projectId, input: {
      name: '분석 서버', host: 'localhost', port: 5432, database: 'analytics', username: 'fixture', environment: 'DEV',
    } });
    await invoke('create_ssh_profile', { projectId, input: {
      name: '관리 호스트', host: 'localhost', port: 22, username: 'fixture', environment: 'DEV',
    } });
    const physical = await invoke('create_database_folder', { projectId, parentId: null, name: '원래 폴더' });
    await invoke('move_database_connection', { projectId, engine: 'sqlite', profileId: profile.id, previousFolderId: null, folderId: physical.id });
    const showProject = async () => {
      await page.reload();
      await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
    };
    await showProject();
    const explorer = page.getByRole('complementary', named('작업 공간 탐색기'));
    const button = label => explorer.getByRole('button', named(label));
    const folder = explorer.getByRole('group', named('원래 폴더 폴더 내용'));
    const connection = folder.getByRole('button', named('상품 연결 DEV'));
    const membership = page.getByRole('dialog', named('가상 그룹 설정'));
    const groups = () => invoke('list_workspace_groups', { projectId });
    const make = async name => {
      await button('가상 그룹 만들기').click();
      const dialog = page.getByRole('dialog', named('가상 그룹 만들기'));
      await dialog.getByLabel('그룹 이름', { exact: true }).fill(name);
      await dialog.getByRole('button', named('만들기')).click();
      await dialog.waitFor({ state: 'hidden' });
      await button(name).waitFor();
    };
    const assign = async (label, labels, actionsLabel) => {
      const action = button(label);
      if (actionsLabel && !await action.isVisible()) await button(actionsLabel).click();
      await action.click();
      for (const name of labels) await membership.getByRole('checkbox', named(name)).check();
      await membership.getByRole('button', named('저장')).click();
      await membership.waitFor({ state: 'hidden' });
    };
    await make('일일 점검');
    await make('운영팀');
    await connection.click();
    await assign('상품 연결 가상 그룹 설정', ['일일 점검', '운영팀'], 'SQLite 상품 연결 연결 작업');
    await assign('분석 서버 가상 그룹 설정', ['운영팀'], 'PostgreSQL 분석 서버 연결 작업');
    await assign('sample 가상 그룹 설정', ['일일 점검', '운영팀']);
    await assign('관리 호스트 가상 그룹 설정', ['운영팀']);
    const stored = await groups();
    assert.deepEqual(stored.map(group => group.members.length).sort(), [2, 4]);
    assert.doesNotMatch(JSON.stringify(stored), /localhost|virtual-groups\.sqlite/);
    await assert.rejects(invoke('change_workspace_group_memberships', {
      projectId, target: { kind: 'postgres_object', profile_id: postgres.id, schema_name: 'public', object_name: 'items' },
      addTo: [stored.find(group => group.name === '운영팀').id], removeFrom: [],
    }), /연결한 뒤/);

    await showProject();
    await button('운영팀').click();
    await button('운영팀 그룹의 분석 서버 열기').click();
    await page.getByRole('button', named('PostgreSQL 연결')).waitFor();
    await button('일일 점검').click();
    await button('일일 점검 그룹의 sample 열기').press('Enter');
    await page.getByRole('cell', named('그룹에서 조회')).waitFor();
    await connection.waitFor();
    const search = explorer.getByRole('searchbox', named('탐색기 검색'));
    await search.fill('운영팀 sample');
    await button('운영팀 그룹의 sample 열기').waitFor();
    assert.equal(await button('일일 점검 그룹의 sample 열기').count(), 0);
    assert.equal(await button('운영팀 그룹의 상품 연결 열기').count(), 0);
    await search.press('Escape');
    await connection.waitFor();

    await button('운영팀 그룹 이름 변경').click();
    const rename = page.getByRole('dialog', named('가상 그룹 이름 변경'));
    await rename.getByLabel('그룹 이름', { exact: true }).fill('운영 검토');
    await rename.getByRole('button', named('저장')).click();
    await rename.waitFor({ state: 'hidden' });
    if (await button('운영 검토').getAttribute('aria-expanded') !== 'true') await button('운영 검토').click();
    await button('운영 검토 그룹의 sample 가상 그룹 설정').click();
    await membership.getByRole('checkbox', named('운영 검토')).uncheck();
    await membership.getByRole('button', named('저장')).click();
    await membership.waitFor({ state: 'hidden' });
    await button('운영 검토 그룹의 sample 열기').waitFor({ state: 'detached' });
    await button('일일 점검 그룹의 sample 열기').waitFor();
    await button('운영 검토 그룹 삭제').click();
    const remove = page.getByRole('alertdialog', named('가상 그룹 삭제'));
    await remove.getByRole('button', named('그룹 삭제')).click();
    await remove.waitFor({ state: 'hidden' });
    await button('운영 검토').waitFor({ state: 'detached' });
    await connection.waitFor();
    await button('SSH 관리 호스트 연결').waitFor();
    const layout = await invoke('list_database_folders', { projectId });
    assert.equal(layout.placements.find(item => item.profile_id === profile.id).folder_id, physical.id);
    assert.deepEqual(errors, []);
    console.log('Windows virtual groups passed: multi-group membership, real connection and object navigation, search, persistence, rename, removal, and unchanged folder placement.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
