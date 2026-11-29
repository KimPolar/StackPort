const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const quote = name => '"' + name.replaceAll('"', '""') + '"';
const noFilter = () => ({ filters: [], sort: [], conjunction: 'all' });

async function verifyCreate({ page, command, connection, source, sqlite, query, project, settings }) {
  const id = connection.id;
  sqlite.exec([
    'CREATE TABLE parent_source (id INTEGER PRIMARY KEY); INSERT INTO parent_source VALUES (1);',
    'CREATE TABLE source_layout ("a id" INTEGER, tag TEXT NOT NULL, amount TEXT CHECK(length(amount)>0),',
    "payload BLOB, owner INTEGER REFERENCES parent_source(id), label TEXT GENERATED ALWAYS AS (tag || '/label') STORED,",
    'PRIMARY KEY ("a id", tag));',
    'CREATE INDEX source_layout_amount ON source_layout(amount);',
    "INSERT INTO source_layout (\"a id\",tag,amount,payload,owner) VALUES (9007199254740993,'문서','123.4500',x'00ff',1);",
    "INSERT INTO source_layout (\"a id\",tag) VALUES (9223372036854775807,'끝');",
    'CREATE TABLE uuid_keys (id TEXT PRIMARY KEY, note TEXT NOT NULL);',
    "INSERT INTO uuid_keys VALUES ('40ac129b-9ad1-43ca-a081-1969055afb29','lower'),",
    "('40AC129B-9AD1-43CA-A081-1969055AFB29','upper');",
    "CREATE TABLE mixed_source (value); INSERT INTO mixed_source VALUES (1), ('문자열');",
  ].join(' '));
  const schema = (await command('postgres_schemas', { id, page: 0 })).schemas.find(item => item.name === 'report');
  const targetName = '신규 "재고"';
  const target = 'report.' + quote(targetName);
  const exists = async name => (await query("SELECT (pg_catalog.to_regclass('report." + quote(name) + "') IS NOT NULL)::text"))[0][0] === 'true';
  const launcher = page.getByRole('button', { name: 'SQLite에서 테이블 만들기', exact: true });
  const dialog = page.getByRole('dialog', { name: 'SQLite에서 새 테이블로 전송', exact: true });
  const review = dialog.getByRole('button', { name: '전송 미리보기', exact: true });
  const apply = dialog.getByRole('button', { name: '테이블을 만들고 전송', exact: true });
  await launcher.click();
  await dialog.getByRole('combobox', { name: 'SQLite 테이블 또는 뷰', exact: true }).selectOption({ label: 'source_layout' });
  const tableInput = dialog.getByRole('textbox', { name: '새 PostgreSQL 테이블 이름', exact: true });
  await tableInput.fill(targetName);
  assert.equal(await dialog.getByRole('checkbox', { name: '원본 기본 키 유지', exact: true }).isChecked(), true);
  await dialog.getByRole('textbox', { name: 'amount 대상 열 이름', exact: true }).fill('금액"원');
  await dialog.getByRole('combobox', { name: 'amount 대상 타입', exact: true }).selectOption('numeric');
  await dialog.getByRole('button', { name: '전송 프로필 저장', exact: true }).click();
  await dialog.getByLabel('전송 프로필 이름', { exact: true }).fill('재고 테이블 생성');
  await dialog.getByRole('button', { name: '프로필 저장', exact: true }).click();
  await dialog.getByRole('status').getByText('전송 프로필을 저장했습니다.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '저장된 SQLite 전송', exact: true }).click();
  const profiles = page.getByRole('dialog', { name: '저장된 SQLite 전송', exact: true });
  await profiles.getByRole('region', { name: '재고 테이블 생성', exact: true }).getByRole('button', { name: '설정 열기', exact: true }).click();
  await dialog.getByRole('combobox', { name: 'amount 대상 타입', exact: true }).waitFor();
  assert.equal(await tableInput.inputValue(), targetName);
  assert.equal(await dialog.getByRole('textbox', { name: 'amount 대상 열 이름', exact: true }).inputValue(), '금액"원');
  assert.equal(await dialog.getByRole('combobox', { name: 'amount 대상 타입', exact: true }).inputValue(), 'numeric');
  assert.equal(await dialog.getByRole('checkbox', { name: '원본 기본 키 유지', exact: true }).isChecked(), true);
  await review.click();
  await dialog.getByText('2행 · 6개 열 · 문제 0건', { exact: true }).waitFor();
  const ddl = await dialog.getByLabel('PostgreSQL 생성 SQL', { exact: true }).textContent();
  assert.match(ddl, /CREATE TABLE "report"\."신규 ""재고"""/);
  assert.match(ddl, /"a id" pg_catalog\.int8 NOT NULL/);
  assert.match(ddl, /"tag" pg_catalog\.text NOT NULL/);
  assert.match(ddl, /"금액""원" pg_catalog\.numeric/);
  assert.match(ddl, /PRIMARY KEY \("a id", "tag"\)/);
  await dialog.locator('summary').filter({ hasText: '수동 이전에 참고할 SQLite 원본 SQL' }).click();
  const sourceDdl = await dialog.getByLabel('SQLite 원본 SQL', { exact: true }).textContent();
  assert.match(sourceDdl, /REFERENCES parent_source/);
  assert.match(sourceDdl, /GENERATED ALWAYS/);
  assert.match(sourceDdl, /source_layout_amount/);
  assert.equal(await exists(targetName), false);
  await dialog.getByRole('checkbox', { name: '생성할 구조와 추가할 행 수를 확인했습니다.', exact: true }).check();
  assert.equal(await apply.isEnabled(), false);
  await dialog.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  const grid = page.getByRole('region', { name: 'PostgreSQL 조회 결과', exact: true });
  await grid.getByText('테이블 생성 · 행 2개 전송 및 검증 완료', { exact: true }).waitFor();
  await page.getByRole('complementary', { name: 'PostgreSQL 객체 탐색', exact: true })
    .getByRole('button', { name: /^신규 "재고"/, pressed: true }).waitFor();
  assert.deepEqual(await query('SELECT "a id"::text, tag, "금액""원"::text, encode(payload,\'hex\'), owner::text, label FROM ' + target + ' ORDER BY "a id"'), [
    ['9007199254740993','문서','123.4500','00ff','1','문서/label'],
    ['9223372036854775807','끝',null,null,null,'끝/label'],
  ]);
  assert.deepEqual(await query("SELECT pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conrelid='report." + quote(targetName) +
    "'::pg_catalog.regclass AND contype='p'"), [['PRIMARY KEY ("a id", tag)']]);
  assert.deepEqual(await query("SELECT count(*)::text FROM pg_catalog.pg_constraint WHERE conrelid='report." + quote(targetName) +
    "'::pg_catalog.regclass AND contype IN ('f','c','u')"), [['0']]);

  const create = (name, object, columns, copyKey = true, scope = noFilter()) => command('preview_sqlite_postgres_create_transfer', {
    id, input: { schema: schema.id, table: name, profile_id: source.id, object, scope, columns, copy_primary_key: copyKey },
  });
  const submit = (preview, confirmation = 'PROD') => command('apply_postgres_row_paste', {
    id, token: preview.token, approval: preview.approved.approval, confirmation,
  });
  const col = (source, dataType = null) => ({ source, target: source, data_type: dataType });
  await assert.rejects(create(targetName, 'source_layout', [col('tag')], false), /같은 이름의 객체/);
  await assert.rejects(create('테'.repeat(22), 'source_layout', [col('tag')], false), /63바이트/);
  await assert.rejects(create('invalid_pk', 'source_layout', [col('tag')]), /기본 키 열을 하나씩 모두/);
  const mixed = await create('mixed_destination', 'mixed_source', [col('value')], false);
  assert.equal(mixed.approved, null);
  assert.match(mixed.issues[0].message, /저장 타입이 섞여/);
  assert.equal(await exists('mixed_destination'), false);

  const reader = await command('create_postgres_profile', { projectId: project.id,
    input: { ...settings, name: 'CREATE 권한 검증', username: 'fixture_reader', environment: 'DEV' } });
  const limited = await command('open_postgres', { profile: reader, password: 'fixture-reader-password', confirmation: '', gridEdit: true });
  try {
    await assert.rejects(command('preview_sqlite_postgres_create_transfer', {
      id: limited.id, input: { schema: schema.id, table: 'denied_create', profile_id: source.id, object: 'source_layout',
        scope: noFilter(), columns: [col('tag')], copy_primary_key: false },
    }), /USAGE와 CREATE 권한/);
    assert.equal(await exists('denied_create'), false);
  } finally {
    await command('close_postgres', { id: limited.id });
  }

  const rollback = await create('rolled_back_create', 'uuid_keys', [col('id', 'uuid'), col('note')]);
  assert.equal(rollback.row_count, 2);
  assert.equal(rollback.issue_count, 0);
  await assert.rejects(submit(rollback, ''), /PROD/);
  assert.equal(await exists('rolled_back_create'), false);
  await assert.rejects(submit(rollback), /테이블 생성과 데이터 전송을 롤백|23505/);
  assert.equal(await exists('rolled_back_create'), false);

  const racing = await create('collision_after_review', 'source_layout', [col('a id'), col('tag')]);
  const createLate = await command('execute_postgres_script', { id, request: randomUUID(), input: {
    source: "CREATE TABLE report.collision_after_review (marker text PRIMARY KEY); INSERT INTO report.collision_after_review VALUES ('existing');",
    scope: { kind: 'document' }, autocommit: true, confirmation: 'PROD',
  } });
  assert.equal(createLate.status, 'succeeded');
  await assert.rejects(submit(racing), /같은 이름의 객체/);
  assert.deepEqual(await query('SELECT marker FROM report.collision_after_review'), [['existing']]);

  const empty = await create('empty_transfer', 'source_layout', [col('a id'), col('tag')], true,
    { ...noFilter(), filters: [{ column: 'tag', condition: { kind: 'eq', value: { kind: 'text', value: 'absent' } } }] });
  assert.equal(empty.row_count, 0);
  assert.match(empty.ddl, /"a id" pg_catalog\.int8 NOT NULL/);
  assert.equal((await submit(empty)).result.rows, 0);
  assert.deepEqual(await query('SELECT count(*)::text FROM report.empty_transfer'), [['0']]);

  const events = (await command('list_audit_events', {})).events.filter(event => event.operation === 'postgres.transfer.sqlite.create');
  assert.deepEqual(events.filter(event => event.outcome === 'succeeded').map(event => event.affected_count), [0,2]);
  assert.equal(events.filter(event => event.outcome === 'failed').length, 2);
  assert.ok(events.every(event => event.policy === 'postgres-sqlite-create-transfer-prod-confirmed'));
  assert.doesNotMatch(JSON.stringify(events), /123\.4500|source_layout_amount|SQLite 전송 원본\.sqlite/);
  console.log('Windows SQLite transfer with new PostgreSQL table passed: quoted identifiers, composite PK, typed data, mixed types, manual DDL, create permissions, empty scope, duplicate-key rollback and late name collision.');
}

module.exports = { verifyCreate };
