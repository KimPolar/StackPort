// Run via postgres-smoke.cjs with STACKPORT_GRID_CLIPBOARD_ONLY=1.
// All mutations are confined to the newly initialized TLS fixture and SQLite test file.
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { verifyRecordForm } = require('./record-form.cjs');
const { verifyTextTools } = require('./cell-editor.cjs');
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => scope.getByLabel(name, { exact: true });

async function verify(page, fixture, root, password) {
  assert.ok(path.isAbsolute(root) && path.resolve(root) !== path.parse(root).root);
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  page.setDefaultTimeout(15000);
  await page.setViewportSize({ width: 1580, height: 940 });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  await button(page, '명령 팔레트').waitFor();
  const info = await invoke('get_runtime_info');
  const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
  assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));

  const seed = path.join(root, 'clipboard.sql');
  fs.writeFileSync(seed, 'CREATE TABLE report.clipboard_test (id bigint PRIMARY KEY, label text NOT NULL, extra text, amount numeric(30,3));\n' +
    'GRANT SELECT, INSERT, UPDATE ON report.clipboard_test TO fixture_reader;\n' +
    'CREATE TABLE report.scan_parent(id integer PRIMARY KEY, label text);\n' +
    'CREATE TABLE report.scan_child(PRIMARY KEY(id)) INHERITS (report.scan_parent);\n' +
    'CREATE TABLE report.scan_policy(id integer PRIMARY KEY, label text);\n' +
    "INSERT INTO report.scan_parent VALUES (7, 'inherited-value');\n" +
    "INSERT INTO report.scan_child VALUES (7, 'inherited-value');\n" +
    "INSERT INTO report.scan_policy VALUES (7, 'inherited-value');\n" +
    'ALTER TABLE report.scan_policy ENABLE ROW LEVEL SECURITY;\n' +
    'GRANT SELECT ON report.scan_parent, report.scan_child, report.scan_policy TO fixture_reader;\n', { flag: 'wx' });
  fixture.runScript(seed);
  // The referenced key starts with a bigint beyond JS's exact integer range.
  // Both tables store the columns in the opposite order to the FK declaration.
  const references = path.join(root, 'postgres-references.sql');
  fs.writeFileSync(references, `
    CREATE TABLE report."fk ""catalog""" (
      branch text NOT NULL, serial_no bigint NOT NULL, access_token text, title text,
      PRIMARY KEY (serial_no, branch)
    ) PARTITION BY RANGE (serial_no);
    CREATE TABLE report.fk_catalog_default PARTITION OF report."fk ""catalog""" DEFAULT;
    INSERT INTO report."fk ""catalog"""
      SELECT '지점-' || n, 9007199254740992::bigint + n, 'do-not-display',
             CASE WHEN n = 35 THEN 'O''Brien %_ 서울' WHEN n = 34 THEN 'O''Brien XYZ 서울'
                  ELSE '참조 대상 ' || n END
      FROM generate_series(1,35) n;
    CREATE TABLE report.fk_choice_child (
      id integer PRIMARY KEY, branch text NOT NULL, parent_no bigint NOT NULL,
      FOREIGN KEY (parent_no, branch) REFERENCES report."fk ""catalog"""(serial_no, branch)
    );
    INSERT INTO report.fk_choice_child VALUES (1, '지점-1', 9007199254740993);
    GRANT SELECT ON report."fk ""catalog""" TO fixture_reader;
    GRANT SELECT, UPDATE ON report.fk_choice_child TO fixture_reader;
    CREATE TABLE report.fk_grid_child (
      id integer PRIMARY KEY, branch text NOT NULL, parent_no bigint NOT NULL,
      FOREIGN KEY (parent_no, branch) REFERENCES report."fk ""catalog"""(serial_no, branch)
    );
    INSERT INTO report.fk_grid_child VALUES
      (1, '지점-1', 9007199254740993), (2, '지점-2', 9007199254740994);
    GRANT SELECT, UPDATE, INSERT ON report.fk_grid_child TO fixture_reader;
    CREATE TABLE report.fk_read_parent (
      location text, amount numeric(20,3), id int, detail text, tags text[],
      PRIMARY KEY (id, amount, location)
    );
    INSERT INTO report.fk_read_parent VALUES ( 'O''Brien %_', 1.2, 123, repeat('가', 700), ARRAY['x']);
    CREATE TABLE report.fk_read_child (
      number int, branch text, price numeric(20,5), parent_id bigint,
      FOREIGN KEY (parent_id, price, branch) REFERENCES report.fk_read_parent
    );
    INSERT INTO report.fk_read_child SELECT n, 'O''Brien %_', 1.2, 123 FROM generate_series(1,52) n;
    INSERT INTO report.fk_read_child VALUES (53, NULL, 1.2, 123);
    CREATE TABLE report.fk_read_policy (
      branch text, price numeric(20,5), parent_id bigint,
      FOREIGN KEY (parent_id, price, branch) REFERENCES report.fk_read_parent
    );
    ALTER TABLE report.fk_read_policy ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON report.fk_read_parent, report.fk_read_child, report.fk_read_policy TO fixture_reader;
    CREATE VIEW report.record_count_wait AS SELECT 1 AS id FROM pg_catalog.pg_sleep(4);
    GRANT SELECT ON report.record_count_wait TO fixture_reader;
    CREATE TABLE report.record_navigation (id bigint PRIMARY KEY, label text NOT NULL);
    INSERT INTO report.record_navigation
      SELECT 9007199254740992::bigint + n, '보관 항목 ' || n FROM generate_series(1,103) n;
    GRANT SELECT ON report.record_navigation TO fixture_reader;
  `, { flag: 'wx' });
  fixture.runScript(references);
  const file = path.join(fs.mkdtempSync(path.join(root, 'copy-')), 'source.sqlite');
  const sqlite = new DatabaseSync(file);
  const original = [
    [9007199254740993n, '가,나\t"다"\n두 번째 줄', null, '9007199254740993.125'],
    [9007199254740995n, "=O'Brien", '', '-0.875'],
  ];
  const check = name => {
    const statement = sqlite.prepare('SELECT * FROM ' + name + ' ORDER BY id');
    statement.setReadBigInts(true);
    return statement.all().map(row => Object.values(row));
  };
  async function picture(scope, name) {
    assert.ok(await scope.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const content = el.querySelector('.paste-content');
      return bounds.left >= -1 && bounds.right <= innerWidth + 1 && bounds.top >= -1 &&
        bounds.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1 &&
        (!content || content.scrollWidth <= content.clientWidth + 1);
    }), name + ' has unexpected overflow');
    await scope.screenshot({ path: path.join(root, 'clipboard-' + name + '.png') });
  }
  try {
    for (const table of ['original', 'csv_replay', 'json_replay', 'insert_replay']) {
      sqlite.exec('CREATE TABLE ' + table + ' (id INTEGER PRIMARY KEY, label TEXT, extra TEXT, amount TEXT)');
    }
    sqlite.exec("CREATE TABLE typed_rows (id INTEGER PRIMARY KEY, label TEXT, extra TEXT DEFAULT '기본값', amount TEXT)");
    for (const row of original) sqlite.prepare('INSERT INTO original VALUES (?,?,?,?)').run(...row);
    const { id: projectId } = await invoke('create_project', { name: '행 복사 검증' });
    await invoke('create_sqlite_profile', { projectId, name: '재고', path: file, environment: 'DEV' });
    const profile = await invoke('create_postgres_profile', { projectId, input: {
      name: '이동 대상', host: 'localhost', port: fixture.port, database: 'postgres',
      username: 'fixture_reader', ca_path: fixture.ca, environment: 'PROD',
    } });
    await readPostgresRelations();
    await page.reload();
    await field(page, '프로젝트').selectOption(projectId);
    // Intercept writes to keep the user's real Windows clipboard untouched.
    await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true,
      value: async value => { window.copiedRows = value; } }));
    const explorer = role(page, 'complementary', '작업 공간 탐색기');
    const grid = page.locator('.database-results:visible');
    const tools = role(page, 'group', '선택한 행 복사 옵션');

    async function copy(format) {
      await role(tools, 'combobox', '복사 형식').selectOption(format);
      await page.evaluate(() => { window.copiedRows = null; });
      await button(tools, '선택한 행 복사').click();
      await page.waitForFunction(() => typeof window.copiedRows === 'string');
      return page.evaluate(() => window.copiedRows);
    }
    async function paste(name, format, value) {
      await button(page, '행 붙여넣기').click();
      const dialog = role(page, 'dialog', name + ' 행 붙여넣기');
      await role(dialog, 'combobox', '붙여넣기 형식').selectOption(format);
      const heading = field(dialog, '첫 행에 열 이름이 있음');
      if (format === 'csv') {
        await heading.check();
        await field(dialog, 'StackPort의 NULL과 빈 문자열 복원').check();
      } else assert.equal(await heading.count(), 0);
      await field(dialog, '붙여넣을 범위').fill(value);
      if (format === 'csv') await picture(dialog, 'input');
      await button(dialog, '열 매핑').click();
      if (name === 'PostgreSQL') {
        await button(dialog, '붙여넣기 미리보기').waitFor();
        await page.setViewportSize({ width: 480, height: 560 });
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
        await picture(dialog, 'mapping-dark');
        await page.setViewportSize({ width: 1580, height: 940 });
        await page.emulateMedia({ colorScheme: 'light' });
        await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'light');
      }
      await button(dialog, '붙여넣기 미리보기').click();
      const table = role(dialog, 'table', '붙여넣기 미리보기');
      await table.getByText('9007199254740993', { exact: true }).waitFor();
      await table.getByText('NULL', { exact: true }).waitFor();
      await table.getByText('(빈 문자열)', { exact: true }).waitFor();
      const apply = button(dialog, '붙여넣기 적용');
      if (name === 'PostgreSQL') {
        await apply.click();
        await dialog.getByRole('alert').filter({ hasText: 'PROD' }).waitFor();
        assert.equal((await invoke('list_edit_history')).filter(item => item.engine === 'postgres').length, 0);
        const confirm = field(dialog, '운영 환경 확인 · PROD 입력');
        assert.ok(await confirm.evaluate(el => el === document.activeElement));
        await confirm.fill('PROD');
        await dialog.getByRole('alert').waitFor({ state: 'hidden' });
        await picture(dialog, 'postgres-preview');
      } else assert.deepEqual(check(format + '_replay'), []);
      await apply.click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByText('행 2개 붙여넣기 완료', { exact: true }).waitFor();
    }
    async function searchSelected(data) {
      const scroll = role(page, 'region', 'PostgreSQL 데이터 스크롤');
      await scroll.press('Control+f');
      const search = role(page, 'search', '결과 찾기');
      const column = field(search, '찾을 열');
      const query = field(search, '찾을 값');
      const hit = data.locator('td[data-grid-match="current"]');
      const second = field(data, '2행 선택');
      await column.selectOption('1');
      await button(search, '선택한 행만').click();
      await query.fill("O'Brien");
      await hit.getByText("=O'Brien", { exact: true }).waitFor();
      // The selection column shifts the cell index but must never be searched.
      assert.equal(await hit.evaluate(td => td.cellIndex), 2);
      assert.match(await search.getByRole('status').innerText(), /2행 2열/);
      const missing = search.getByRole('status').filter({ hasText: '일치 없음' });
      await second.uncheck();
      await missing.waitFor();
      assert.equal(await hit.count(), 0);
      await second.check();
      await hit.waitFor();
      await column.selectOption('2');
      await missing.waitFor();
      assert.equal(await hit.count(), 0);
      await column.selectOption('1');
      await hit.getByText("=O'Brien", { exact: true }).waitFor();
      await query.press('Escape');
      await search.waitFor({ state: 'hidden' });
      await scroll.and(page.locator(':focus')).waitFor();
      assert.equal(await data.locator('td[data-grid-match]').count(), 0);
      assert.ok(await field(data, '이 페이지의 행 모두 선택').isChecked());
    }
    async function searchPostgresValues() {
      await button(page, '데이터 검색').click();
      const dialog = role(page, 'dialog', '데이터 검색');
      const schema = field(dialog, '검색 범위');
      const column = field(dialog, '열 이름');
      const submit = button(dialog, '검색');
      const results = role(dialog, 'table', '일치하는 셀').locator('tbody tr');
      await schema.selectOption('report');
      await field(dialog, '테이블 이름').fill('scan_');
      await field(dialog, '찾을 값').fill('inherited-value');
      await submit.click();
      await dialog.locator('.data-search-warning').filter({ hasText: '테이블 1개 제외' }).waitFor();
      await button(results.filter({ hasText: 'scan_parent' }), '테이블 열기').waitFor();
      await button(results.filter({ hasText: 'scan_child' }), '행 열기').waitFor();
      assert.equal(await results.count(), 2);
      await field(dialog, '테이블 이름').fill('clipboard_test');
      await column.fill('extra');
      await field(dialog, '찾을 값').fill("O'Brien");
      await submit.click();
      await dialog.getByRole('status').filter({ hasText: '일치하는 셀이 없습니다' }).waitFor();
      await column.fill('label');

      // A locked table must be reported as skipped, not as a complete negative
      // result. The lock belongs only to this fixture and releases on its own.
      const hold = path.join(root, 'value-search-hold.sql');
      const ready = path.join(root, 'value-search-ready.sql');
      fs.writeFileSync(hold, [
        "BEGIN; SET LOCAL lock_timeout = '2s';",
        'LOCK TABLE report.clipboard_test IN ACCESS EXCLUSIVE MODE;',
        'DO $hold$ BEGIN PERFORM pg_catalog.pg_sleep(4); END $hold$; ROLLBACK;',
      ].join('\n'), { flag: 'wx' });
      fs.writeFileSync(ready, [
        'DO $wait$ BEGIN FOR i IN 1..120 LOOP',
        'IF EXISTS (SELECT 1 FROM pg_catalog.pg_locks',
        "WHERE relation='report.clipboard_test'::regclass AND mode='AccessExclusiveLock' AND granted) THEN RETURN; END IF;",
        'PERFORM pg_catalog.pg_sleep(0.025); END LOOP;',
        "RAISE EXCEPTION 'Fixture lock was not acquired'; END $wait$;",
      ].join('\n'), { flag: 'wx' });
      const python = process.env.STACKPORT_TEST_PYTHON;
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
      const lock = spawn(python || 'py.exe', [
        ...(python ? [] : ['-3']), path.join(__dirname, 'postgres-seed.py'), process.env.STACKPORT_POSTGRES_BIN, hold, '--script-only',
      ], {
        windowsHide: true, stdio: 'ignore', timeout: 12000,
        env: { ...env, PGHOST: 'localhost', PGHOSTADDR: '127.0.0.1', PGPORT: String(fixture.port),
          PGUSER: 'fixture_reader', PGPASSWORD: password, PGDATABASE: 'postgres', PGCONNECT_TIMEOUT: '5',
          PGSSLMODE: 'verify-full', PGSSLROOTCERT: fixture.ca, PGCLIENTENCODING: 'UTF8' },
      });
      const released = new Promise(resolve => {
        lock.once('close', resolve);
        lock.once('error', () => resolve(-1));
      });
      try {
        fixture.runScript(ready);
        await submit.click();
        await dialog.locator('.data-search-warning').filter({ hasText: '테이블 1개' }).waitFor();
        await dialog.getByRole('status').filter({ hasText: '일치하는 셀이 없습니다' }).waitFor();
      } finally {
        assert.equal(await released, 0, 'Temporary search lock did not finish normally');
      }
      assert.equal(await results.count(), 0);
      await submit.click();
      await results.filter({ hasText: "O'Brien" }).waitFor();
      assert.equal(await results.count(), 1);
      const cells = results.locator('td');
      assert.match(await cells.nth(0).innerText(), /clipboard_test/);
      assert.equal(await cells.nth(1).innerText(), 'label');
      assert.match(await cells.nth(3).innerText(), /9007199254740995/);
      await button(results, '행 열기').waitFor();
      await picture(dialog, 'postgres-value-search');
      await button(results, '행 열기').click();
      await dialog.waitFor({ state: 'hidden' });
      const controls = page.locator('.table-query-controls:visible');
      await controls.getByText('필터 및 정렬', { exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.table-query-controls[open] input[aria-label$=" 값"]')?.value === '9007199254740995');
      await data.getByText('9007199254740995', { exact: true }).waitFor();
      assert.equal(await data.locator('tbody tr').count(), 1);
      await button(controls, '초기화').click();
      await data.getByText('9007199254740993.125', { exact: true }).waitFor();
      await controls.getByText('필터 및 정렬', { exact: true }).click();
    }
    async function readPostgresRelations() {
      const { id } = await invoke('open_postgres', { profile, password, confirmation: 'PROD', gridEdit: false });
      const resolve = name => invoke('resolve_postgres_catalog_object', { id, profileId: profile.id, schema: 'report', name });
      const count = (object, query = {}, request = randomUUID()) => invoke('postgres_record_count', {
        id, object, request, clauses: { filters: [], conjunction: 'all', sort: [], ...query },
      });
      const list = object => invoke('postgres_relations', { id, object });
      const read = (object, relation, values, page = 0) => invoke('postgres_related_page', {
        id, object, request: randomUUID(),
        input: { relation, page, values: values.map(value => ({ kind: 'text', value })) },
      });
      try {
        const child = await resolve('fk_read_child');
        const parent = await resolve('fk_read_parent');
        assert.equal(await count(child.id), '53');
        assert.equal(await count((await resolve('scan_policy')).id), '0', 'Row security also applies to counts');
        const quoted = await resolve('fk "catalog"');
        const from = { kind: 'integer', value: '9007199254741026' };
        const to = { kind: 'integer', value: '9007199254741027' };
        const query = {
          filters: [
            { column: 'serial_no', condition: { kind: 'between', from, to } },
            { column: 'title', condition: { kind: 'contains', value: "O'Brien %_" } },
          ],
          sort: [{ column: 'branch', direction: 'desc', nulls: 'last' }],
        };
        assert.equal(await count(quoted.id, query), '1');
        assert.equal(await count(quoted.id, { ...query, conjunction: 'any' }), '2');
        await assert.rejects(count(child.id, query), /정렬|필터/);
        const slow = await resolve('record_count_wait');
        const request = randomUUID();
        const pending = assert.rejects(count(slow.id, {}, request), /취소/);
        let cancelled = false;
        for (let i = 0; i < 20 && !cancelled; i++) {
          await new Promise(resolve => setTimeout(resolve, 25));
          cancelled = await invoke('cancel_postgres_sql', { id, request });
        }
        await pending;
        assert.ok(cancelled);
        assert.equal(await count(parent.id), '1', 'Cancellation releases the connection for the next read');
        const [up] = await list(child.id);
        assert.equal(up.direction, 'parent');
        assert.equal(up.object, parent.id);
        assert.deepEqual(up.columns, ['parent_id', 'price', 'branch']);
        assert.deepEqual(up.target_columns, ['id', 'amount', 'location']);
        const fromChild = ['123', '1.20000', "O'Brien %_"];
        const selected = await read(child.id, up, fromChild);
        assert.deepEqual(selected.columns, ['location', 'amount', 'id', 'detail']);
        assert.equal(selected.more_columns, true, 'Unsupported arrays must be omitted');
        assert.equal(selected.rows.length, 1);
        assert.deepEqual(selected.rows[0].slice(0, 3).map(cell => cell.display), ["O'Brien %_", '1.200', '123']);
        assert.equal(selected.rows[0][3].truncated, true);
        assert.equal(selected.rows[0][3].display.length, 512);
        // Preserve the source bigint type even when a different integer width is referenced.
        assert.equal((await read(child.id, up, ['3000000000', ...fromChild.slice(1)])).rows.length, 0);
        await assert.rejects(read(child.id, { ...up, object: child.id }, fromChild), /외래 키/);
        await assert.rejects(read(child.id, { ...up, target_columns: ['id', 'amount', 'detail'] }, fromChild), /외래 키/);
        const relations = await list(parent.id);
        assert.equal(relations.length, 1, 'RLS-protected children must not be advertised');
        const [down] = relations;
        assert.equal(down.direction, 'child');
        assert.equal(down.object, child.id);
        assert.deepEqual(down.target_columns, up.columns);
        assert.deepEqual(down.columns, up.target_columns);
        const fromParent = ['123', '1.200', "O'Brien %_"];
        const first = await read(parent.id, down, fromParent);
        const second = await read(parent.id, down, fromParent, 1);
        assert.equal(first.has_next, true);
        assert.equal(first.rows.length, 50);
        assert.equal(second.has_next, false);
        assert.equal(second.rows.length, 2);
        assert.deepEqual(first.rows.concat(second.rows).map(row => Number(row[0].display)).sort((a, b) => a - b),
          Array.from({ length: 52 }, (_, i) => i + 1));
        const revoke = path.join(root, 'postgres-relation-revoke.sql');
        const restore = path.join(root, 'postgres-relation-restore.sql');
        fs.writeFileSync(revoke, 'REVOKE SELECT ON report.fk_read_child FROM fixture_reader;', { flag: 'wx' });
        fs.writeFileSync(restore, 'GRANT SELECT ON report.fk_read_child TO fixture_reader;', { flag: 'wx' });
        fixture.runScript(revoke);
        try {
          await assert.rejects(count(child.id), /SELECT 권한/);
          await assert.rejects(read(parent.id, down, fromParent), /조회 권한/);
          assert.deepEqual(await list(parent.id), []);
        } finally { fixture.runScript(restore); }
        assert.equal(await count(child.id), '53');
        assert.deepEqual(await list(parent.id), relations);
      } finally { await invoke('close_postgres', { id }); }
    }
    async function choosePostgresReference(catalog, data) {
      await button(catalog, 'fk_choice_child 테이블').click();
      await button(data, '1행 branch 편집').click();
      const edit = role(page, 'dialog', 'PostgreSQL 행 편집');
      const launch = button(edit, 'branch 참조 행 선택');
      await verifyTextTools(edit, '변경할 값');
      const dialog = role(page, 'dialog', '참조 행 선택');
      const rows = role(dialog, 'table', '참조 행 목록').locator('tbody tr');
      const first = rows.filter({ hasText: '지점-1' }).first();
      const last = rows.filter({ hasText: "O'Brien %_ 서울" });
      const query = role(dialog, 'searchbox', '참조 행 검색');
      const preview = button(edit, '변경 미리보기');
      await launch.click();
      await first.waitFor();
      assert.equal(await rows.count(), 30);
      assert.doesNotMatch(await dialog.innerText(), /do-not-display|access_token/);
      await button(dialog, '다음 참조 행 페이지').click();
      await last.waitFor();
      assert.equal(await rows.count(), 5);
      assert.ok(await button(dialog, '다음 참조 행 페이지').isDisabled());
      await button(dialog, '이전 참조 행 페이지').click();
      await first.waitFor();
      await button(first, '선택').click();
      await dialog.waitFor({ state: 'hidden' });
      assert.ok(await preview.isDisabled(), 'Reselecting the same reference should keep the editor clean');

      await launch.click();
      await first.waitFor();
      // Changing privileges after opening the editor must block subsequent reads.
      const revoke = path.join(root, 'postgres-reference-revoke.sql');
      const restore = path.join(root, 'postgres-reference-restore.sql');
      fs.writeFileSync(revoke, 'REVOKE SELECT ON report."fk ""catalog""" FROM fixture_reader;', { flag: 'wx' });
      fs.writeFileSync(restore, 'GRANT SELECT ON report."fk ""catalog""" TO fixture_reader;', { flag: 'wx' });
      fixture.runScript(revoke);
      try {
        await button(dialog, '검색').click();
        await dialog.getByRole('alert').filter({ hasText: '조회 권한' }).waitFor();
        assert.equal(await rows.count(), 0);
      } finally {
        fixture.runScript(restore);
      }
      await query.fill("o'BRIEN %_");
      await query.press('Enter');
      await last.waitFor();
      assert.equal(await rows.count(), 1, 'Search must treat % and _ literally');
      await page.setViewportSize({ width: 540, height: 580 });
      await picture(dialog, 'postgres-reference-narrow');
      await page.setViewportSize({ width: 1580, height: 940 });
      await button(last, '선택').click();
      await dialog.waitFor({ state: 'hidden' });
      const pending = async column => role(edit.getByRole('group').filter({
        has: button(page, column + ' 참조 행 선택'),
      }), 'textbox', '변경할 값').inputValue();
      assert.equal(await pending('branch'), '지점-35');
      assert.equal(await pending('parent_no'), '9007199254741027');
      await launch.click();
      await first.waitFor();
      await query.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await pending('branch'), '지점-35');
      assert.equal(await pending('parent_no'), '9007199254741027');
      await preview.click();
      await edit.getByText('변경 미리보기 · 1행 / 2열', { exact: true }).waitFor();
      await role(edit, 'region', 'branch 변경 비교').getByText('지점-35', { exact: true }).waitFor();
      await role(edit, 'region', 'parent_no 변경 비교').getByText('9007199254741027', { exact: true }).waitFor();
      const confirmation = field(edit, '운영 환경 확인');
      assert.equal(await confirmation.inputValue(), '');
      await confirmation.fill('PROD');
      await button(edit, '변경 적용').click();
      await edit.waitFor({ state: 'hidden' });
      await data.getByText('지점-35', { exact: true }).waitFor();
      await data.getByText('9007199254741027', { exact: true }).waitFor();
    }
    async function browsePostgresRelations(data) {
      // Start at the row just saved through the composite picker. The declared
      // parent has a quoted name, and only its partition contains actual rows.
      const source = button(data, '1행 참조 탐색');
      await source.click();
      const dialog = role(page, 'dialog', '참조 탐색');
      const tabs = role(dialog, 'tablist', '참조 탭');
      const parent = 'report.fk "catalog"';
      const child = 'report.fk_choice_child';
      const up = role(dialog, 'table', parent + ' 관련 행');
      const down = role(dialog, 'table', child + ' 관련 행');
      await button(dialog, '부모 ' + parent + ' 열기').click();
      await up.getByText("O'Brien %_ 서울", { exact: true }).waitFor();
      assert.doesNotMatch(await up.innerText(), /access_token|do-not-display/);
      assert.equal(await up.locator('tbody tr').count(), 1);
      assert.equal(await role(tabs, 'tab', parent).getAttribute('aria-selected'), 'true');
      await button(up, '1행 참조 탐색').click();
      await button(dialog, '자식 ' + child + ' 열기').click();
      await down.getByText('9007199254741027', { exact: true }).waitFor();
      assert.equal(await down.locator('tbody tr').count(), 1);
      assert.equal(await role(tabs, 'tab', child).getAttribute('aria-selected'), 'true');
      assert.equal(await tabs.getByRole('tab').count(), 3);
      await role(tabs, 'tab', parent).click();
      await up.getByText('지점-35', { exact: true }).waitFor();
      await picture(dialog, 'postgres-relation-tabs');
      await role(tabs, 'tab', child).click();
      await down.getByText('지점-35', { exact: true }).waitFor();
      const revoke = path.join(root, 'postgres-relation-ui-revoke.sql');
      const restore = path.join(root, 'postgres-relation-ui-restore.sql');
      fs.writeFileSync(revoke, 'REVOKE SELECT ON report.fk_choice_child FROM fixture_reader;', { flag: 'wx' });
      fs.writeFileSync(restore, 'GRANT SELECT ON report.fk_choice_child TO fixture_reader;', { flag: 'wx' });
      fixture.runScript(revoke);
      try {
        await button(dialog, '새로 고침').click();
        await dialog.getByRole('alert').filter({ hasText: '조회 권한' }).waitFor();
        assert.equal(await down.count(), 0);
      } finally { fixture.runScript(restore); }
      await button(dialog, '새로 고침').click();
      await down.getByText('지점-35', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await source.and(page.locator(':focus')).waitFor();
      await data.getByText('9007199254741027', { exact: true }).waitFor();
    }
    async function previewPostgresReferences(catalog, data) {
      await button(catalog, 'fk_grid_child 테이블').click();
      await data.getByText('지점-2', { exact: true }).waitFor();
      const toggle = button(page, '행 선택');
      if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
      await field(data, '이 페이지의 행 모두 선택').check();
      await button(page, '선택한 행 편집').click();
      const edit = role(page, 'dialog', 'PostgreSQL 여러 행 편집');
      const row = role(edit, 'combobox', '편집할 행');
      const column = role(edit, 'combobox', '변경할 열');
      const value = role(edit, 'textbox', '변경할 값');
      async function selectReference(editor, name, title) {
        await button(editor, name + ' 참조 행 선택').click();
        const picker = role(page, 'dialog', '참조 행 선택');
        const result = role(picker, 'table', '참조 행 목록').locator('tbody tr').filter({
          has: page.getByText(title, { exact: true }),
        });
        await button(result, '선택').click();
        await picker.waitFor({ state: 'hidden' });
      }
      // Capture the displayed order instead of assuming a physical heap order.
      const before = [];
      for (const index of ['0', '1']) {
        await row.selectOption(index);
        await column.selectOption('branch');
        const branch = await value.inputValue();
        await column.selectOption('parent_no');
        before.push([branch, await value.inputValue()]);
      }
      assert.notDeepEqual(before[0], before[1]);
      await selectReference(edit, 'parent_no', '참조 대상 3');
      const after = ['지점-3', '9007199254740995'];
      for (const [index, expected] of [before[0], after].entries()) {
        await row.selectOption(String(index));
        await column.selectOption('branch');
        assert.equal(await value.inputValue(), expected[0]);
        await column.selectOption('parent_no');
        assert.equal(await value.inputValue(), expected[1]);
      }
      await button(edit, '변경 미리보기').click();
      await edit.getByText('변경 미리보기 · 1행 / 2셀', { exact: true }).waitFor();
      for (const [index, name] of ['branch', 'parent_no'].entries()) {
        const diff = role(edit, 'region', '2행 ' + name + ' 변경 비교');
        await diff.getByText(before[1][index], { exact: true }).waitFor();
        await diff.getByText(after[index], { exact: true }).waitFor();
        assert.equal(await role(edit, 'region', '1행 ' + name + ' 변경 비교').count(), 0);
      }
      assert.equal(await field(edit, '운영 환경 확인').inputValue(), '');
      await button(edit, '닫기').last().click();
      await button(edit, '변경 버리기').click();
      await edit.waitFor({ state: 'hidden' });
      await toggle.click();

      await button(page, '행 추가').click();
      const insert = role(page, 'dialog', 'PostgreSQL 행 추가');
      await field(insert, 'id 값').fill('3');
      await selectReference(insert, 'branch', '참조 대상 4');
      assert.equal(await field(insert, 'id 값').inputValue(), '3');
      assert.equal(await field(insert, 'branch 값').inputValue(), '지점-4');
      assert.equal(await field(insert, 'parent_no 값').inputValue(), '9007199254740996');
      await button(insert, '행 추가 미리보기').click();
      const preview = role(insert, 'region', '추가할 행');
      await preview.getByText('지점-4', { exact: true }).waitFor();
      await preview.getByText('9007199254740996', { exact: true }).waitFor();
      await button(insert, '취소').click();
      await button(insert, '변경 버리기').click();
      await insert.waitFor({ state: 'hidden' });

      const unchanged = path.join(root, 'check-postgres-reference-drafts.sql');
      fs.writeFileSync(unchanged, `
        DO $check$ BEGIN
          IF (SELECT count(*) FROM report.fk_grid_child) <> 2 OR EXISTS (
            SELECT 1 FROM report.fk_grid_child
            WHERE (id, branch, parent_no) NOT IN
              ((1, '지점-1', 9007199254740993), (2, '지점-2', 9007199254740994))
          ) THEN RAISE EXCEPTION 'A discarded FK draft changed table contents'; END IF;
        END $check$;
      `, { flag: 'wx' });
      fixture.runScript(unchanged);
    }
    async function previewReplacement(engine) {
      const pg = engine === 'PostgreSQL';
      await button(page, '선택한 행 편집').click();
      const edit = role(page, 'dialog', engine + ' 여러 행 편집');
      const row = role(edit, 'combobox', '편집할 행');
      const value = role(edit, 'textbox', '변경할 값');
      await role(edit, 'combobox', '변경할 열').selectOption('label');
      if (pg) {
        // Exercise replacement on a pending draft as well as an unedited cell.
        assert.equal(await value.inputValue(), original[0][1]);
        await value.fill("접수 O'Brien / O'Brien");
      }
      await edit.locator('summary').filter({ hasText: '찾기 및 바꾸기' }).click();
      await field(edit, '찾을 문자열').fill(pg ? "O'Brien" : '째');
      const replacementText = field(edit, '바꿀 문자열');
      await replacementText.fill('[$&]');
      await edit.getByText(pg ? '2개 셀 · 3곳 일치' : '2개 셀 · 2곳 일치', { exact: true }).waitFor();
      await replacementText.press('Enter');
      assert.equal(await replacementText.inputValue(), '[$&]');
      assert.equal(await value.inputValue(), pg ? "접수 O'Brien / O'Brien" : '둘째');
      await picture(edit, pg ? 'replace-postgres' : 'replace-draft');
      const footer = edit.locator('.dialog-actions');
      const footerVisible = () => footer.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
      });
      assert.ok(await footerVisible(), 'Edit actions are outside the dialog');
      if (!pg) {
        await page.setViewportSize({ width: 540, height: 580 });
        await replacementText.focus();
        await replacementText.scrollIntoViewIfNeeded();
        await picture(edit, 'replace-narrow');
        assert.ok(await footerVisible(), 'Edit actions disappeared in the short window');
        await page.setViewportSize({ width: 1580, height: 940 });
      }
      await button(edit, '초안에 반영').click();
      const expected = pg ? ['접수 [$&] / [$&]', '=[$&]'] : ['둘[$&]', '첫[$&]'];
      for (const [i, replacement] of expected.entries()) {
        await row.selectOption(String(i));
        assert.equal(await value.inputValue(), replacement);
      }
      await button(edit, '변경 미리보기').click();
      await edit.getByText('변경 미리보기 · 2행 / 2셀', { exact: true }).waitFor();
      await picture(edit, pg ? 'replace-preview-postgres' : 'replace-preview');
      for (const [i, replacement] of expected.entries()) {
        await role(edit, 'region', (i + 1) + '행 label 변경 비교').getByText(replacement, { exact: true }).waitFor();
      }
      return edit;
    }

    await button(explorer, '재고 DEV').click();
    await button(explorer, 'original').click();
    await button(grid, '행 선택').click();
    await field(grid, '이 페이지의 행 모두 선택').check();
    const tsv = await copy('tsv');
    assert.ok(tsv.startsWith('id\tlabel\textra\tamount\n'));
    assert.ok(tsv.includes("'=O'Brien"));
    await field(tools, '스프레드시트 수식 보호').uncheck();
    const csv = await copy('csv');
    assert.match(csv, /"가,나\t""다""\n두 번째 줄",\\N,/);
    await picture(grid, 'csv');
    const envelope = await copy('json');
    assert.deepEqual(JSON.parse(envelope).rows[0][0], { integer: '9007199254740993' });
    assert.equal(JSON.parse(envelope).format, 'stackport.sqlite-results');
    await role(tools, 'combobox', '복사 형식').selectOption('sql');
    await field(tools, '대상 테이블').fill('insert_replay');
    const script = await copy('sql');
    assert.match(script, /^INSERT INTO "insert_replay"/);
    assert.deepEqual(check('insert_replay'), []);
    // Only the test harness executes the generated SQL, on the isolated file.
    sqlite.exec(script);
    assert.deepEqual(check('insert_replay'), original);
    await button(grid, '행 선택').click();
    await button(explorer, 'csv_replay').click();
    await grid.getByText('조회된 행이 없습니다.', { exact: true }).waitFor();
    await paste('SQLite', 'csv', csv);
    assert.deepEqual(check('csv_replay'), original);

    await button(page, 'PostgreSQL 이동 대상 열기').click();
    await button(page, 'PostgreSQL 연결').click();
    const login = role(page, 'dialog', 'PostgreSQL 연결');
    await field(login, 'PostgreSQL 암호').fill(password);
    await login.getByLabel('이 연결에서 데이터 그리드 편집 허용').check();
    await login.getByLabel('운영 환경 확인').fill('PROD');
    await button(login, '연결').click();
    const catalog = role(page, 'complementary', 'PostgreSQL 객체 탐색');
    await button(catalog, 'report').click();
    await button(catalog, 'clipboard_test 테이블').click();
    await paste('PostgreSQL', 'json', envelope);
    const data = role(page, 'table', 'PostgreSQL 데이터');
    await data.getByText('9007199254740993.125', { exact: true }).waitFor();
    await searchPostgresValues();
    await button(page, '행 선택').click();
    await field(data, '이 페이지의 행 모두 선택').check();
    await button(page, '열 통계').click();
    const stats = role(page, 'dialog', '열 통계');
    await role(stats, 'combobox', '분석할 열').selectOption({ label: 'amount' });
    await stats.getByText('9007199254740992.25', { exact: true }).waitFor();
    assert.equal(await button(stats, '선택한 행').getAttribute('aria-pressed'), 'true');
    await button(stats, '닫기').click();
    await stats.waitFor({ state: 'hidden' });
    await searchSelected(data);
    const pgText = await copy('json');
    assert.equal(JSON.parse(pgText).format, 'stackport.postgres-results');
    assert.equal(JSON.parse(pgText).rows[0][0], '9007199254740993');
    const pgSql = await copy('sql');
    assert.match(pgSql, /^INSERT INTO "report"\."clipboard_test"/);
    assert.ok(pgSql.includes("O''Brien"));
    // Replay into a second table inside the temporary cluster, then compare both directions.
    await field(tools, '대상 테이블').fill('replay "quoted"');
    const replay = await copy('sql');
    const validation = path.join(root, 'check-insert.sql');
    const compare = [
      'DO $body$ BEGIN IF EXISTS ((TABLE report."replay ""quoted""" EXCEPT ALL TABLE report.clipboard_test)',
      'UNION ALL (TABLE report.clipboard_test EXCEPT ALL TABLE report."replay ""quoted"""))',
      "THEN RAISE EXCEPTION 'PostgreSQL clipboard data does not match original rows'; END IF; END $body$;",
    ].join('\n');
    fs.writeFileSync(validation, [
      'CREATE TABLE report."replay ""quoted""" (LIKE report.clipboard_test INCLUDING ALL);',
      replay, compare,
    ].join('\n'), { flag: 'wx' });
    fixture.runScript(validation);
    const unchanged = path.join(root, 'check-unapplied-edit.sql');
    fs.writeFileSync(unchanged, compare, { flag: 'wx' });
    const pgEdit = await previewReplacement('PostgreSQL');
    assert.equal(await field(pgEdit, '운영 환경 확인').inputValue(), '');
    fixture.runScript(unchanged);
    await button(pgEdit, '닫기').last().click();
    await button(pgEdit, '변경 버리기').click();
    await pgEdit.waitFor({ state: 'hidden' });
    fixture.runScript(unchanged);
    await require('./edit-history.cjs').postgresHistory(page, invoke, profile.id, password);
    fixture.runScript(unchanged);
    await choosePostgresReference(catalog, data);
    const rowEntry = (await invoke('list_edit_history')).find(item => item.engine === 'postgres' && item.operation === 'postgres.edit.row');
    assert.equal(rowEntry.status, 'committed');
    assert.match(rowEntry.statements[0].sql, /^UPDATE ONLY /);
    assert.ok(!JSON.stringify(rowEntry).includes('지점-35'));
    await browsePostgresRelations(data);
    await previewPostgresReferences(catalog, data);
    await button(catalog, 'record_navigation 테이블').click();
    await data.getByText('보관 항목 100', { exact: true }).waitFor();
    await verifyRecordForm(page, page, data, {
      root, engine: 'PostgreSQL', size: 100,
      values: n => [String(9007199254740992n + BigInt(n)), '보관 항목 ' + n],
    });
    await button(page, 'PostgreSQL 연결 끊기').click();
    await button(explorer, '재고 DEV').click();
    await button(explorer, 'json_replay').click();
    await grid.getByText('조회된 행이 없습니다.', { exact: true }).waitFor();
    await paste('SQLite', 'json', pgText);
    assert.deepEqual(check('json_replay'), original);
    await button(explorer, 'typed_rows').click();
    await grid.getByText('조회된 행이 없습니다.', { exact: true }).waitFor();
    await button(grid, '행 붙여넣기').click();
    const json = role(page, 'dialog', 'SQLite 행 붙여넣기');
    await role(json, 'combobox', '붙여넣기 형식').selectOption('json');
    const documents = role(json, 'textbox', '붙여넣을 범위');
    await documents.fill('[{"id":1,"id":2}]');
    await button(json, '열 매핑').click();
    await json.getByRole('alert').filter({ hasText: '중복' }).waitFor();
    await documents.fill('[{"id":9007199254740993,"label":"첫째","amount":1234567890.123456789},{"id":2,"label":"둘째","extra":null}]');
    await button(json, '열 매핑').click();
    await button(json, '붙여넣기 미리보기').click();
    assert.deepEqual(check('typed_rows'), []);
    await button(json, '붙여넣기 적용').click();
    await json.waitFor({ state: 'hidden' });
    const before = [[2n, '둘째', null, null], [9007199254740993n, '첫째', '기본값', '1234567890.123456789']];
    assert.deepEqual(check('typed_rows'), before);
    await grid.getByText('둘째', { exact: true }).waitFor();
    const selectRows = button(grid, '행 선택');
    if (await selectRows.getAttribute('aria-pressed') !== 'true') await selectRows.click();
    await field(grid, '이 페이지의 행 모두 선택').check();
    const edit = await previewReplacement('SQLite');
    assert.deepEqual(check('typed_rows'), before);
    await button(edit, '변경 적용').click();
    await edit.waitFor({ state: 'hidden' });
    await grid.getByText('첫[$&]', { exact: true }).waitFor();
    assert.deepEqual(check('typed_rows'), [[2n, '둘[$&]', null, null], [9007199254740993n, '첫[$&]', '기본값', '1234567890.123456789']]);
    assert.deepEqual(errors, []);
    console.log('SQLite TSV, CSV, typed JSON and SQL copy, TLS PostgreSQL transfer, statistics, PROD approval, locked-table value search, composite references for row, grid and insert edits, read-only parent and child navigation, grid search and reviewed replacements passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'clipboard-failure.png') }).catch(() => {});
    throw error;
  } finally {
    sqlite.close();
    await page.evaluate(() => { delete navigator.clipboard.writeText; delete window.copiedRows; }).catch(() => {});
  }
}
module.exports = { verify };
