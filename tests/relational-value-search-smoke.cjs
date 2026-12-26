// Isolated Windows WebView test. The session and database replies are local fixtures.
// The real Tauri handlers are exercised first with deliberately closed session IDs.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { chooseDatabase } = require('./database-picker.cjs');
const { openFromValueSearch } = require('./relational-value-search.cjs');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => scope.getByLabel(name, { exact: true });
const desktop = { width: 1450, height: 900 };
const first = '9223372036854775747';
const second = '9223372036854775807';

async function createSession(page, prefix, engine) {
  const native = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await native('create_project', { name: engine + ' 검색 검증' });
  const id = 'closed-' + prefix;
  const input = { term: 'needle', schema: null, column: '', table: '', case_sensitive: false, whole: false };
  await assert.rejects(native('search_' + prefix + '_values', { id, request: crypto.randomUUID(), input }), /닫혔습니다/);
  await assert.rejects(native('search_' + prefix + '_values', { id, request: crypto.randomUUID(), input: { ...input, term: '' } }), /128/);
  await page.reload();
  await field(page, '프로젝트').selectOption(project.id);
  await page.evaluate(({ prefix, first, second }) => {
    const bridge = window.__TAURI_INTERNALS__;
    const next = window.fetch.bind(window);
    const session = { id: 'local-' + prefix, database: 'ORDERS_DB', version: 'fixture' };
    const snow = prefix === 'snowflake';
    const table = '주문 "상세"';
    const item = schema => ({ name: table, schema, kind: 'table',
      id: snow ? JSON.stringify([schema, table]) : schema === 'SALES' ? 102 : 103 });
    const columns = ['TENANT', 'ID', 'LABEL'].map(name => ({
      name, data_type: name === 'LABEL' ? 'VARCHAR' : 'NUMBER', nullable: false, identity: false,
    }));
    const record = (value, label) => ['1', value, label].map(text => ({ text, encoding: 'utf8', bytes: null, truncated: false }));
    const fixture = window.searchProbe = { requests: [], reads: [], stops: [], errors: [] };
    const pending = new Map();
    const hit = (schema, value) => ({
      schema, table, kind: 'table', column: 'ID', excerpt: value, engine: null, schema_id: null,
      object_id: snow ? null : item(schema).id, catalog_id: snow ? item(schema).id : null,
      keys: snow ? [] : [{ column: 'TENANT', kind: 'text', value: '1' }, { column: 'ID', kind: 'text', value }],
    });
    const result = hits => ({ hits, scanned_tables: 1, skipped_tables: 0, skipped_columns: 0, oversized_cells: 0, truncated: false });
    const handlers = {
      [prefix + '_credential_status']: () => ({ supported: true, stored: false, usable: false }),
      ['open_' + prefix]: () => session,
      ['close_' + prefix]: () => null,
      [prefix + '_schemas']: () => ({ items: ['SALES', 'ARCHIVE'], has_next: false }),
      [prefix + '_objects']: ({ schema }) => ({ items: [item(schema)], has_next: false }),
      [prefix + '_columns']: () => ({ items: columns, has_next: false }),
      [prefix + '_data']: ({ id, page, object, clauses }) => {
        fixture.reads.push({ id, object, page, clauses });
        const all = [record(first, '부산'), record(second, '서울')];
        const selected = clauses.filters.length ? all.filter(row => clauses.filters.every(filter =>
          filter.condition.kind === 'eq' && filter.condition.value.value === row[columns.findIndex(c => c.name === filter.column)].text)) : all;
        return { columns, rows: selected, has_next: false, more_columns: false, stable_order: !snow, query_sql: '' };
      },
      ['search_' + prefix + '_values']: ({ id, request, input }) => {
        if (id !== session.id || !request) throw new Error('Wrong session or request');
        fixture.requests.push({ id, request, input });
        if (input.term === '취소') return new Promise(resolve => pending.set(request, resolve));
        if (input.term === '오류') throw new Error('테스트 조회 시간 초과');
        if (input.schema === null) return result([hit('ARCHIVE', first)]);
        return result([hit(input.schema, input.term)]);
      },
      ['cancel_' + prefix + '_query']: ({ id, requestId }) => {
        if (id !== session.id || !pending.has(requestId)) throw new Error('Wrong cancellation target');
        fixture.stops.push(requestId);
        // Simulate Stop getting ahead of request registration, then a late result.
        if (fixture.stops.length === 1) return false;
        pending.get(requestId)(result([hit('SALES', first)]));
        pending.delete(requestId);
        return true;
      },
    };
    const routes = new Map(Object.entries(handlers).map(([cmd, fn]) => [bridge.convertFileSrc(cmd, 'ipc'), fn]));
    window.fetch = async (url, options) => {
      if (!routes.has(url)) return next(url, options);
      try {
        const reply = await routes.get(url)(JSON.parse(options.body));
        return Response.json(reply, { headers: { 'Tauri-Response': 'ok' } });
      } catch (error) {
        if (error.message !== '테스트 조회 시간 초과') fixture.errors.push(error.message);
        return Response.json(error.message, { headers: { 'Tauri-Response': 'error' } });
      }
    };
  }, { prefix, first, second });

  await chooseDatabase(page, engine);
  const profile = role(page, 'dialog', engine + ' 연결 추가');
  await profile.getByLabel('연결 이름').fill('주문 관리');
  if (prefix === 'snowflake') {
    await profile.getByLabel('계정 식별자 또는 호스트').fill('test-fixture');
  } else {
    await profile.getByLabel('호스트 이름 또는 IP').fill('localhost');
    await profile.getByLabel(prefix === 'sql_server' ? '로그인 이름' : '사용자 이름').fill('reader');
  }
  await field(profile, prefix === 'oracle' ? '서비스 이름' : '데이터베이스 이름').fill('ORDERS_DB');
  await button(profile, '저장').click();
  await profile.waitFor({ state: 'detached' });
  const workspace = role(page, 'region', engine + ' 작업 공간');
  await button(workspace, engine + ' 연결').click();
  const login = role(page, 'dialog', engine + ' 연결');
  await field(login, prefix === 'snowflake' ? 'Snowflake 액세스 토큰 (PAT)' : engine + ' 암호').fill('synthetic-fixture');
  await button(login, '연결').click();
  await login.waitFor({ state: 'detached' });
  await button(workspace, 'SALES').click();
  return workspace;
}

async function verify(page, prefix, engine) {
  const workspace = await createSession(page, prefix, engine);
  const snow = prefix === 'snowflake';
  const trigger = button(workspace, '데이터 검색');
  const dialog = role(page, 'dialog', '데이터 검색');
  const term = field(dialog, '찾을 값');
  const status = dialog.getByRole('status');
  await trigger.click();
  await term.fill('취소');
  await term.press('Enter');
  await button(dialog, '검색 중단').click();
  await status.filter({ hasText: '검색을 중단했습니다' }).waitFor();
  assert.equal(await dialog.getByRole('table').count(), 0);
  const stopped = await page.evaluate(() => window.searchProbe);
  assert.deepEqual(stopped.stops, [stopped.requests[0].request, stopped.requests[0].request]);
  await term.fill('오류');
  await term.press('Enter');
  await dialog.getByRole('alert').filter({ hasText: '테스트 조회 시간 초과' }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.textContent.includes('데이터 검색'));

  const table = '주문 "상세"';
  for (const value of [first, second]) {
    const detail = await openFromValueSearch(page, workspace, engine, {
      schema: 'SALES', table, column: 'ID', term: value,
      keys: snow ? undefined : [['TENANT', '1'], ['ID', value]],
      capture: value === first ? async dialog => {
        if (snow) {
          await page.setViewportSize({ width: 460, height: 565 });
          await page.emulateMedia({ colorScheme: 'dark' });
          await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
        }
        assert.ok(await dialog.evaluate(el => {
          const box = el.getBoundingClientRect();
          return el.scrollWidth <= el.clientWidth + 1 && box.width <= innerWidth && box.height <= innerHeight;
        }));
        await dialog.screenshot({ path: path.join(root, prefix + '-value-search.png') });
        await page.setViewportSize(desktop);
        await page.emulateMedia({ colorScheme: 'light' });
      } : undefined,
    });
    const state = await page.evaluate(() => window.searchProbe);
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.requests.at(-1).input, { term: value, column: 'ID', table, schema: 'SALES', whole: true, case_sensitive: true });
    const read = state.reads.at(-1);
    assert.equal(read.object, snow ? JSON.stringify(['SALES', table]) : 102);
    assert.equal(read.page, 0);
    assert.equal(read.clauses.filters.length, snow ? 0 : 2);
    if (snow) assert.equal(await detail.locator('tbody tr').count(), 2);
  }
  await trigger.click();
  await field(dialog, '검색 범위').selectOption('');
  await term.fill(first);
  await term.press('Enter');
  await button(dialog, snow ? '테이블 열기' : '행 열기').click();
  await workspace.getByText('ARCHIVE · 테이블', { exact: true }).waitFor();
  await role(workspace, 'table', engine + ' 데이터 미리보기').locator('tbody tr').first().waitFor();
  const state = await page.evaluate(() => window.searchProbe);
  assert.equal(state.requests.at(-1).input.schema, null);
  assert.equal(state.reads.at(-1).object, snow ? JSON.stringify(['ARCHIVE', table]) : 103);
  assert.equal(new Set(state.requests.map(item => item.request)).size, state.requests.length);
  assert.deepEqual(state.errors, []);
}

async function main() {
  assert.ok(root && path.isAbsolute(root) && path.resolve(root) !== path.parse(root).root);
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const [page] = browser.contexts().flatMap(context => context.pages());
    page.setDefaultTimeout(15000);
    await page.setViewportSize(desktop);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await button(page, '명령 팔레트').waitFor();
    const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    for (const [prefix, engine] of [['sql_server', 'SQL Server'], ['oracle', 'Oracle Database'], ['snowflake', 'Snowflake']]) {
      try { await verify(page, prefix, engine); }
      catch (cause) {
        await page.screenshot({ path: path.join(root, prefix + '-failure.png') }).catch(() => {});
        throw cause;
      }
    }
    assert.deepEqual(errors, []);
    console.log('SQL Server, Oracle and Snowflake search UI passed with local session fixtures and native closed-session validation.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
