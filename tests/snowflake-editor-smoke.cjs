const assert = require('node:assert/strict');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { chooseDatabase } = require('./database-picker.cjs');
const { saveDefaultSet } = require('./parameter-set-fixture.cjs');
const { verifySqlDocumentTabs } = require('./sql-document-tabs.cjs');
const { optInToSqlHistory } = require('./sql-history-opt-in.cjs');
const auth = process.env.STACKPORT_SNOWFLAKE_FIXTURE_AUTH || 'pat';

async function verify(page) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.setDefaultTimeout(15000);
  const project = await page.evaluate(() =>
    window.__TAURI_INTERNALS__.invoke('create_project', { name: 'Snowflake 편집기 검증' }));
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('snowflake_query_parameters', {
    input: { sql: 'SELECT ?', first_line: 1, cursor_byte: null },
  })), 1);
  await page.evaluate(projectId => {
    const bridge = window.__TAURI_INTERNALS__;
    const fetchNative = window.fetch.bind(window);
    const routes = new Map([
      'open_snowflake', 'snowflake_schemas', 'snowflake_objects', 'close_snowflake',
      'snowflake_search_objects', 'snowflake_columns', 'snowflake_data',
      'snowflake_resolve_catalog_object', 'set_workspace_favorite', 'list_workspace_favorites',
      'snowflake_credential_status', 'forget_snowflake_token',
      'run_snowflake_query', 'cancel_snowflake_query',
    ].map(name => [bridge.convertFileSrc(name, 'ipc'), name]));
    let pending;
    let storedToken = false;
    let profileId;
    let favorite = null;
    const view = { id: '["PUBLIC","REPORTING_VIEW"]', schema: 'PUBLIC', name: 'REPORTING_VIEW', kind: 'view' };
    const plan = (value, line) => ({
      line, query_id: '00000000-0000-4000-8000-000000000001', warning: null,
      data: {
        columns: [{ name: 'VALUE', data_type: 'TEXT' }],
        rows: [[{ text: value, encoding: 'utf8', bytes: null, truncated: false }]],
        rows_received: 1, more_columns: false,
      },
    });
    const reply = (overrides = {}) => ({
      status: 'succeeded', statements: [], elapsed_ms: 200, error: null,
      server_interrupted: null, server_completed: true, audit_warning: false, ...overrides,
    });
    async function respond(name, args) {
      if (name === 'open_snowflake') {
        if (args.confirmation !== 'PROD') throw new Error('Expected production login confirmation');
        if (args.useSavedToken) {
          if (!storedToken || args.token !== null || args.rememberToken) throw new Error('Expected a stored token request');
        } else {
          if (args.token !== 'synthetic-token-for-local-ui-test' || !args.rememberToken) throw new Error('Expected a token with explicit storage');
          storedToken = true;
        }
        profileId = args.profileId;
        return { id: 'snowflake-fixture', database: 'DEMO', version: 'fixture', context: 'READER / DEMO_WH' };
      }
      if (name === 'snowflake_credential_status') return { supported: true, stored: storedToken, usable: storedToken };
      if (name === 'forget_snowflake_token') { storedToken = false; return; }
      if (name === 'snowflake_schemas') return { items: ['PUBLIC'], has_next: false };
      if (name === 'snowflake_objects') return { items: [view], has_next: false };
      if (name === 'snowflake_search_objects') {
        const expected = { schema: null, kind: null, field: 'name', term: 'REPORTING_VIEW', page: 0 };
        if (args.id !== 'snowflake-fixture' || JSON.stringify(args.input) !== JSON.stringify(expected)) throw new Error('Wrong catalog search scope');
        return { items: [view, { ...view, schema: 'ARCHIVE', id: '["ARCHIVE","REPORTING_VIEW"]' }], has_next: false };
      }
      if (name === 'set_workspace_favorite') {
        const { target, scope } = args;
        if (args.projectId !== projectId || scope !== 'project' || target.kind !== 'native_relational_object' ||
            target.engine !== 'snowflake' || target.profile_id !== profileId || target.schema_name !== view.schema || target.object_name !== view.name) {
          throw new Error('Wrong favorite scope or object');
        }
        if (args.present && args.sessionId !== 'snowflake-fixture') throw new Error('Expected a live session when pinning');
        favorite = args.present ? { scope, target } : null;
        return;
      }
      if (name === 'list_workspace_favorites') return args.projectId === projectId && favorite ? [favorite] : [];
      if (name === 'snowflake_resolve_catalog_object') {
        if (args.id !== 'snowflake-fixture' || args.profileId !== profileId || args.schema !== view.schema || args.name !== view.name) {
          throw new Error('Wrong saved object lookup');
        }
        return view;
      }
      if (name === 'snowflake_columns' || name === 'snowflake_data') {
        if (args.id !== 'snowflake-fixture' || args.object !== view.id) throw new Error('Wrong selected object');
        return name === 'snowflake_columns' ? { items: [], has_next: false } : { columns: [], rows: [], stable_order: false };
      }
      if (name === 'close_snowflake') return;
      if (name === 'cancel_snowflake_query') {
        if (pending?.id !== args.requestId) return false;
        const { resolve, completed } = pending;
        pending = null;
        resolve(reply({
          status: 'cancelled', server_completed: completed, server_interrupted: completed ? null : true,
        }));
        return true;
      }
      if (name === 'run_snowflake_query') {
        if (args.id !== 'snowflake-fixture') throw new Error('Wrong test session');
        const { sql, first_line: line, cursor_byte: cursor } = args.input;
        if (sql.includes('BIND_TEST')) {
          const wanted = "SELECT '?', ?::NUMBER(38,6) AS BIND_TEST, ?::VARCHAR";
          if (sql !== wanted || line !== 2 || cursor !== null) throw new Error('Wrong selected binding scope');
          const parameters = args.input.parameters;
          if (JSON.stringify(parameters) !== JSON.stringify([
            { kind: 'decimal', value: '-12345678901234567890123456789012.345678', masked: true },
            { kind: 'null', masked: false },
          ])) throw new Error('Wrong typed Snowflake bindings');
          return reply({ statements: [plan(parameters[0].value, 2)] });
        }
        if (sql.includes('WAITING')) return new Promise(resolve => {
          pending = { id: args.requestId, resolve, completed: sql.includes('DOWNLOAD') };
        });
        if (sql.includes('ERROR')) return reply({
          status: 'failed', server_completed: false,
          error: { line, code: '000904', sql_state: '42000', message: 'SQL compilation error: invalid identifier' },
        });
        if (sql.includes('UPDATE')) {
          if (args.input.confirmation !== 'PROD') throw new Error('Expected production SQL confirmation');
          return reply({ statements: [{ line, data: null, warning: null, stats: { num_rows_updated: 2 } }] });
        }
        if (cursor !== null) {
          const after = new TextEncoder().encode("SELECT '한글';\n").length;
          if (cursor !== after || line !== 1) throw new Error('Expected current statement byte offset');
          return reply({ statements: [plan('현재 문장', 2)] });
        }
        if (sql === "SELECT '두 번째';") {
          if (line !== 2) throw new Error('Expected selected statement line');
          return reply({ statements: [plan('선택 문장', line)] });
        }
        if (sql === "SELECT '한글';\nSELECT '두 번째';") {
          return reply({ statements: [plan('한글', 1), plan('두 번째', 2)] });
        }
        throw new Error('Unexpected Snowflake editor input');
      }
      throw new Error('Unexpected Snowflake IPC command');
    }
    // Tauri defines invoke as read-only. Intercept its Windows custom-protocol fetch.
    window.fetch = async (resource, options) => {
      const name = routes.get(resource);
      if (!name) return fetchNative(resource, options);
      try {
        const value = await respond(name, JSON.parse(options.body));
        return Response.json(value ?? null, { headers: { 'Tauri-Response': 'ok' } });
      } catch (error) {
        return Response.json(error.message, { headers: { 'Tauri-Response': 'error' } });
      }
    };
  }, project.id);
  await chooseDatabase(page, 'Snowflake');
  const profile = page.getByRole('dialog', { name: 'Snowflake 연결 추가', exact: true });
  await profile.getByLabel('연결 이름').fill('Snowflake 편집기 픽스처');
  await profile.getByLabel('계정 식별자 또는 호스트').fill('stackport-fixture');
  await profile.getByLabel('데이터베이스 이름').fill('DEMO');
  await profile.getByLabel('인증 방식').selectOption(auth);
  await profile.getByLabel('환경').selectOption('PROD');
  await profile.getByRole('button', { name: '저장', exact: true }).click();
  await profile.waitFor({ state: 'detached' });
  const workspace = page.getByRole('region', { name: 'Snowflake 작업 공간', exact: true });
  const login = page.getByRole('dialog', { name: 'Snowflake 연결', exact: true });
  const tokenLabel = auth === 'pat' ? 'Snowflake 액세스 토큰 (PAT)' : 'Snowflake OAuth 액세스 토큰';
  async function openWorkspace(open = () => workspace.getByRole('button', { name: 'Snowflake 연결', exact: true }).click()) {
    await open();
    await login.getByLabel(tokenLabel, { exact: true }).fill('synthetic-token-for-local-ui-test');
    await login.getByLabel('연결 성공 후 Windows에 토큰 저장', { exact: true }).check();
    await login.getByLabel('운영 환경 확인').fill('PROD');
    await login.getByRole('button', { name: '연결', exact: true }).click();
    await login.waitFor({ state: 'detached' });
  }
  await openWorkspace();
  await workspace.getByRole('button', { name: 'PUBLIC', exact: true }).waitFor();

  const mode = workspace.getByRole('group', { name: 'Snowflake 작업 보기', exact: true });
  const showEditor = mode.getByRole('button', { name: 'SQL 편집기', exact: true });
  const browse = mode.getByRole('button', { name: '객체 탐색', exact: true });
  await showEditor.click();
  await page.keyboard.press('Control+Shift+P');
  const objectPalette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
  const objectSearch = objectPalette.getByRole('combobox', { name: '명령 검색', exact: true });
  await objectSearch.fill('REPORTING_VIEW');
  const objectHit = objectPalette.getByRole('option', { name: /REPORTING_VIEW.*PUBLIC.*뷰/ });
  assert.equal(await objectHit.count(), 0);
  await objectPalette.getByRole('button', { name: '연결에서 객체 검색', exact: true }).click();
  await objectHit.waitFor();
  await objectPalette.getByRole('option', { name: /REPORTING_VIEW.*ARCHIVE.*뷰/ }).waitFor();
  await objectSearch.press('Enter');
  await objectPalette.waitFor({ state: 'detached' });
  await workspace.getByRole('heading', { name: 'REPORTING_VIEW', exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'REPORTING_VIEW');
  await require('./network-object-favorite.cjs').verifyNetworkObjectFavorite(page, {
    workspace, object: 'REPORTING_VIEW', qualified: 'PUBLIC.REPORTING_VIEW', disconnect: 'Snowflake 연결 끊기',
    loginTitle: 'Snowflake 연결', connect: openWorkspace,
  });
  await openWorkspace();
  await showEditor.click();
  await verifySqlDocumentTabs(page, workspace, 'Snowflake SQL 문장');
  await optInToSqlHistory(page, workspace);
  const pane = workspace.getByRole('region', { name: 'Snowflake SQL 편집기', exact: true });
  const editor = pane.getByRole('textbox', { name: 'Snowflake SQL 문장', exact: true });
  const results = pane.getByRole('region', { name: 'Snowflake 실행 결과', exact: true });
  const grid = results.getByRole('table', { name: 'Snowflake SQL 결과 표', exact: true });
  const all = pane.getByRole('button', { name: '전체 실행', exact: true });
  await editor.fill("SELECT '한글';\nSELECT '두 번째';");
  await all.click();
  await grid.getByText('한글', { exact: true }).waitFor();
  await results.getByRole('combobox', { name: '문장 결과' }).selectOption('1');
  await grid.getByText('두 번째', { exact: true }).waitFor();
  await results.getByText('00000000-0000-4000-8000-000000000001', { exact: true }).waitFor();
  const originalTab = workspace.getByRole('tab', { name: 'SQL 1', exact: true });
  await workspace.getByRole('button', { name: '새 SQL 탭', exact: true }).click();
  const newTab = workspace.getByRole('tab', { name: 'SQL 3', exact: true });
  assert.equal(await newTab.getAttribute('aria-selected'), 'true');
  assert.equal(await editor.inputValue(), '');
  assert.equal(await results.count(), 0);
  await newTab.press('Delete');
  assert.equal(await originalTab.getAttribute('aria-selected'), 'true');
  await grid.getByText('두 번째', { exact: true }).waitFor();
  await editor.press('Control+End');
  await editor.press('Home');
  await editor.press('Control+Enter');
  await grid.getByText('현재 문장', { exact: true }).waitFor();
  await results.getByRole('combobox', { name: '문장 결과' }).waitFor({ state: 'detached' });
  await editor.press('Shift+End');
  await pane.getByRole('button', { name: '선택 실행', exact: true }).click();
  await grid.getByText('선택 문장', { exact: true }).waitFor();

  const decimal = '-12345678901234567890123456789012.345678';
  const bindSql = "SELECT '앞 문장';\nSELECT '?', ?::NUMBER(38,6) AS BIND_TEST, ?::VARCHAR";
  const bindAction = pane.getByRole('button', { name: '매개변수 실행', exact: true });
  await editor.fill(bindSql);
  await editor.press('Control+a');
  await bindAction.click();
  await pane.getByRole('alert').filter({ hasText: '문장 하나' }).waitFor();
  await editor.press('Control+End');
  await editor.press('Shift+Home');
  await bindAction.click();
  const form = page.getByRole('dialog', { name: 'Snowflake SQL 바인드 변수', exact: true });
  await form.getByLabel('?1 형식', { exact: true }).selectOption('decimal');
  const decimalInput = form.getByLabel('?1 값', { exact: true });
  await decimalInput.fill(decimal);
  await form.getByLabel('?2 형식', { exact: true }).selectOption('null');
  const sets = await saveDefaultSet(form, 'Snowflake 정확 소수');
  await form.getByRole('button', { name: '취소', exact: true }).click();
  await editor.press('Control+End');
  await editor.press('Shift+Home');
  await bindAction.click();
  await sets.getByText('매개변수 세트를 불러왔습니다.', { exact: true }).waitFor();
  assert.equal(await form.getByLabel('?1 형식', { exact: true }).inputValue(), 'decimal');
  assert.equal(await form.getByLabel('?2 형식', { exact: true }).inputValue(), 'null');
  assert.equal(await decimalInput.inputValue(), decimal);
  await form.getByLabel('?1 값 숨기기', { exact: true }).check();
  assert.equal(await decimalInput.getAttribute('type'), 'password');
  await form.getByRole('button', { name: '매개변수로 실행', exact: true }).click();
  await form.waitFor({ state: 'detached' });
  await grid.getByText(decimal, { exact: true }).waitFor();

  await editor.fill("UPDATE demo SET x = 1;");
  await all.click();
  const risk = page.getByRole('dialog', { name: '운영 SQL 실행 검토', exact: true });
  await risk.getByText('1줄 · UPDATE', { exact: true }).waitFor();
  await risk.getByText('행을 제한하는 WHERE 조건을 확인할 수 없습니다.', { exact: true }).waitFor();
  const execute = risk.getByRole('button', { name: 'SQL 실행', exact: true });
  assert.equal(await execute.isEnabled(), false);
  await risk.getByRole('button', { name: '취소', exact: true }).click();
  await risk.waitFor({ state: 'detached' });
  assert.equal(await results.getByText('수정 2행', { exact: true }).count(), 0);
  await all.click();
  await risk.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await execute.click();
  await results.getByText('수정 2행', { exact: true }).waitFor();
  await editor.fill("SELECT ERROR;");
  await all.click();
  const alert = results.getByRole('alert');
  await alert.waitFor();
  assert.match(await alert.innerText(), /오류 000904.*SQLSTATE 42000/);
  for (const [sql, expected] of [
    ["SELECT 'WAITING';", /실행 중단.*서버가 실행 중단을 확인했습니다/],
    ["SELECT 'WAITING DOWNLOAD';", /서버 실행 완료 · 결과 수신 중단/],
  ]) {
    await editor.fill(sql);
    await all.click();
    assert.equal(await workspace.getByRole('button', { name: '새 SQL 탭', exact: true }).isDisabled(), true);
    await pane.getByRole('button', { name: '실행 중단', exact: true }).click();
    const status = results.getByRole('status');
    await status.waitFor();
    assert.match(await status.innerText(), expected);
  }
  await browse.click();
  await workspace.getByRole('button', { name: 'PUBLIC', exact: true }).waitFor();
  await showEditor.click();
  assert.equal(await editor.inputValue(), "SELECT 'WAITING DOWNLOAD';");
  const historyAction = workspace.getByRole('button', { name: '최근 SQL', exact: true });
  const history = page.getByRole('dialog', { name: '최근 SQL', exact: true });
  const entries = history.getByRole('list', { name: '실행 기록 목록' });
  const reveal = history.getByRole('button', { name: 'SQL 원문 표시', exact: true });
  await browse.click();
  await page.keyboard.press('Control+Shift+P');
  await objectSearch.fill('최근 SQL');
  await objectPalette.getByRole('option', { name: /최근 SQL/ }).first().click();
  assert.doesNotMatch(await entries.innerText(), /WAITING|BIND_TEST|1234567890/u);
  await entries.getByRole('button', { name: /현재 문장 · 완료/u }).click();
  await reveal.click();
  assert.equal(await history.getByLabel('실행한 SQL 원문', { exact: true }).textContent(), "SELECT '두 번째'");
  await history.getByRole('button', { name: '새 탭에서 열기', exact: true }).click();
  await history.waitFor({ state: 'detached' });
  await editor.waitFor({ state: 'visible' });
  assert.equal(await editor.inputValue(), "SELECT '두 번째'");
  assert.equal(await results.count(), 0);

  await historyAction.click();
  await entries.getByRole('button', { name: /문서 전체 · 완료.*UPDATE/su }).click();
  await history.getByText(/영향받은 행 2개/u).waitFor();
  await history.getByRole('checkbox', { name: '이 연결의 SQL 원문 보관', exact: true }).uncheck();
  await history.getByText('이 기록은 값을 가린 미리보기로 보관했습니다.', { exact: true }).waitFor();
  assert.equal(await reveal.count(), 0);
  await history.getByRole('button', { name: '닫기', exact: true }).click();
  await history.waitFor({ state: 'detached' });
  await editor.fill("SELECT '한글';\nSELECT '두 번째';");
  await all.click();
  await grid.getByText('한글', { exact: true }).waitFor();
  await historyAction.click();
  assert.match(await entries.getByRole('button').first().innerText(), /문서 전체 · 완료/u);
  assert.equal(await reveal.count(), 0);
  await history.getByRole('checkbox', { name: '이 연결의 SQL 원문 보관', exact: true }).check();
  assert.equal(await reveal.count(), 0);
  await history.getByRole('button', { name: '닫기', exact: true }).click();
  await history.waitFor({ state: 'detached' });
  await page.evaluate(projectId => window.__TAURI_INTERNALS__.invoke('save_sql_template', {
    projectId, write: { kind: 'create', template: { name: '로컬 상태', folder: '', favorite: false, sql: 'SELECT 1;', dialect: 'sqlite' } },
  }), project.id);
  const snowflakeSql = 'SELECT ?::NUMBER AS amount;';
  await editor.fill(snowflakeSql);
  await workspace.getByRole('button', { name: 'SQL 템플릿', exact: true }).click();
  const library = page.getByRole('dialog', { name: 'SQL 템플릿', exact: true });
  await library.getByText(/SQLite용 템플릿입니다.*Snowflake/u).waitFor();
  await library.getByRole('button', { name: '현재 SQL로 만들기', exact: true }).click();
  assert.equal(await library.getByLabel('SQL 방언', { exact: true }).inputValue(), 'snowflake');
  await library.getByLabel('템플릿 이름', { exact: true }).fill('웨어하우스 조회');
  await library.getByRole('button', { name: '템플릿 저장', exact: true }).click();
  await library.getByLabel('템플릿 방언', { exact: true }).selectOption('snowflake');
  assert.equal(await library.getByRole('button', { name: /로컬 상태/u }).count(), 0);
  assert.equal(await library.getByLabel('저장된 템플릿 SQL', { exact: true }).textContent(), snowflakeSql);
  await library.getByRole('button', { name: '새 탭에서 열기', exact: true }).click();
  await workspace.getByRole('tab', { name: '웨어하우스 조회', selected: true, exact: true }).waitFor();
  assert.equal(await editor.inputValue(), snowflakeSql);
  assert.equal(await results.count(), 0);
  await workspace.getByRole('button', { name: 'Snowflake 연결 끊기', exact: true }).click();
  const connect = workspace.getByRole('button', { name: 'Snowflake 연결', exact: true });
  await connect.click();
  await login.getByLabel('저장한 토큰 사용', { exact: true }).check();
  assert.equal(await login.getByLabel(tokenLabel, { exact: true }).count(), 0);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: 'Snowflake 연결 끊기', exact: true }).click();
  await connect.click();
  await login.getByRole('button', { name: '저장한 토큰 삭제', exact: true }).click();
  await login.getByText('저장한 토큰을 삭제했습니다.', { exact: true }).waitFor();
  assert.equal(await login.getByLabel('저장한 토큰 사용', { exact: true }).count(), 0);
  await login.getByRole('button', { name: '취소', exact: true }).click();
  assert.deepEqual(errors, []);
}

async function main() {
  assert.ok(auth === 'pat' || auth === 'oauth');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9369');
  try {
    await verify(browser.contexts()[0].pages()[0]);
    console.log(`Snowflake ${auth} token controls, catalog palette, scoped favorites and editor passed with mocked IPC.`);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
