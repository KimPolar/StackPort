/* Use an isolated desktop data folder and WebView2 CDP endpoint. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { requestClose, withSecondDesktopInstance } = require('./desktop-instance.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep));
const editor = page => page.getByRole('region', { name: '모델 문서 편집', exact: true });
const inspector = page => editor(page).getByRole('region', { name: '엔터티 속성', exact: true });
const entityName = page => inspector(page).getByLabel('엔터티 이름', { exact: true });
const confirm = page => page.getByRole('dialog', { name: '모델 변경 내용', exact: true });
const library = page => page.getByRole('complementary', { name: '프로젝트 모델 목록', exact: true });

async function enterModels(page) {
  await page.getByRole('button', { name: '모델', exact: true }).click();
  await page.getByRole('region', { name: '데이터 모델', exact: true }).waitFor();
}

async function addEntity(page, name, column, primary) {
  await editor(page).getByRole('button', { name: '엔터티 추가', exact: true }).click();
  await entityName(page).fill(name);
  await inspector(page).getByRole('button', { name: '속성 추가', exact: true }).click();
  await inspector(page).getByLabel('속성 이름', { exact: true }).fill(column);
  await inspector(page).getByLabel('자료형', { exact: true }).fill('INTEGER');
  if (primary) await inspector(page).getByLabel('기본 키', { exact: true }).check();
}

async function waitDraft(invoke, projectId, id, name) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const model = await invoke('open_schema_model', { projectId, id });
    if (model.draft?.document.entities[1]?.name === name) return model;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The model draft was not saved.');
}

async function verifySqliteImport(command, projectId, oldId) {
  const database = path.join(root, 'model-source.sqlite');
  const sqlite = new DatabaseSync(database);
  sqlite.exec(`CREATE TABLE Parent (version INTEGER, code TEXT NOT NULL DEFAULT 'New', PRIMARY KEY(code, version),
      CONSTRAINT uq_parent_version UNIQUE(version));
    CREATE TABLE Child (code TEXT, version INTEGER, FOREIGN KEY(code, version) REFERENCES Parent ON DELETE CASCADE ON UPDATE SET NULL);
    CREATE INDEX ix_parent_version ON Parent(version DESC) WHERE code <> 'archived';
    CREATE INDEX ix_parent_expression ON Parent(lower(code));
    INSERT INTO Parent(version, code) VALUES (1, 'fixture');`);
  sqlite.close();
  const original = fs.readFileSync(database);
  const source = await command('create_sqlite_profile', { projectId, name: 'SQLite 모델 원본', path: database, environment: 'DEV' });
  const applyPath = path.join(root, 'model-apply-target.sqlite');
  fs.copyFileSync(database, applyPath);
  const target = new DatabaseSync(applyPath);
  target.exec("INSERT INTO Child VALUES ('fixture', 1)");
  target.close();
  const applyProfile = await command('create_sqlite_profile', { projectId, name: 'SQLite 모델 적용 대상', path: applyPath, environment: 'PROD' });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /주문 모델/ }).click();
    await editor(page).getByLabel('모델 이름', { exact: true }).fill('가져오기 전 초안');
    await page.getByRole('button', { name: '데이터베이스', exact: true }).click();
    await page.getByRole('button', { name: 'SQLite 모델 원본 DEV', exact: true }).click();
    await page.getByRole('button', { name: '관계도', exact: true }).click();
    const diagram = page.getByRole('dialog', { name: 'SQLite 관계도', exact: true });
    await diagram.getByRole('button', { name: '관계도 내보내기', exact: true }).click();
    const liveExport = page.getByRole('dialog', { name: '관계도 내보내기', exact: true });
    await liveExport.getByRole('status').getByText(/테이블 2개 · 관계 1개/).waitFor();
    const livePath = path.join(root, 'live-sqlite.svg');
    await liveExport.getByLabel('새 파일 경로', { exact: true }).fill(livePath);
    await liveExport.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await liveExport.getByText('관계도를 저장했습니다.', { exact: true }).waitFor();
    assert.match(fs.readFileSync(livePath, 'utf8'), /Child → Parent/);
    await liveExport.getByRole('button', { name: '닫기', exact: true }).click();
    await liveExport.waitFor({ state: 'hidden' });
    await diagram.waitFor();
    await diagram.getByLabel('관계도 테이블 검색', { exact: true }).fill('Child');
    await diagram.getByRole('button', { name: '모델로 가져오기', exact: true }).click();
    const importDialog = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
    await importDialog.getByText('선택 범위 밖의 관계 1개 제외', { exact: true }).waitFor();
    await importDialog.getByLabel('테이블 검색', { exact: true }).fill('Parent');
    await importDialog.getByRole('button', { name: '표시된 테이블 선택', exact: true }).click();
    await importDialog.getByRole('status').getByText('테이블 2개 · 관계 1개', { exact: true }).waitFor();
    await importDialog.getByText('모델에서 표현할 수 없는 인덱스 1개 제외', { exact: true }).waitFor();
    await importDialog.getByLabel('모델 이름', { exact: true }).fill('SQLite 가져온 모델');
    if (process.env.STACKPORT_TEST_MODEL_IMPORT_SCREENSHOT) {
      await importDialog.screenshot({ path: process.env.STACKPORT_TEST_MODEL_IMPORT_SCREENSHOT });
    }
    await importDialog.getByRole('button', { name: '모델 만들기', exact: true }).click();
    await confirm(page).getByRole('button', { name: '초안 보관', exact: true }).click();
    await editor(page).getByRole('heading', { name: 'SQLite 가져온 모델', exact: true }).waitFor();
    assert.equal((await invoke('open_schema_model', { projectId, id: oldId })).draft.document.name, '가져오기 전 초안');
    const imported = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'SQLite 가져온 모델');
    const { document } = await invoke('open_schema_model', { projectId, id: imported.id });
    const parent = document.entities.find(entity => entity.name === 'Parent');
    assert.deepEqual(parent.columns.map(item => item.primary_key_position), [2, 1]);
    assert.equal(parent.columns[1].default_sql, "'New'");
    assert.deepEqual(parent.constraints.map(({ kind, name, columns }) => ({ kind, name, columns })), [
      { kind: 'unique', name: 'uq_parent_version', columns: [parent.columns[0].id] },
    ]);
    assert.equal(parent.indexes.length, 1);
    assert.equal(parent.indexes[0].name, 'ix_parent_version');
    assert.deepEqual(parent.indexes[0].columns, [{ column: parent.columns[0].id, descending: true }]);
    assert.equal(parent.indexes[0].where_sql, "code <> 'archived'");
    assert.equal(document.relationships[0].on_update, 'SET NULL');
    assert.equal(document.relationships[0].on_delete, 'CASCADE');
    assert.equal(document.engine, 'sqlite');
    assert.equal(document.format, 2);
    await editor(page).getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: 'Child' });
    const targetKey = editor(page).getByRole('combobox', { name: '대상 키', exact: true });
    await targetKey.selectOption({ label: 'UNIQUE · uq_parent_version (version)' });
    const sourceColumn = document.entities.find(entity => entity.name === 'Child').columns.find(column => column.name === 'version');
    assert.equal(await editor(page).getByRole('combobox', { name: '시작 속성', exact: true }).inputValue(), sourceColumn.id);
    assert.equal(await editor(page).getByRole('combobox', { name: '대상 속성', exact: true }).inputValue(), parent.columns[0].id);
    await targetKey.selectOption({ label: '기본 키 (code, version)' });
    await editor(page).getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
    const ddl = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
    await ddl.getByText('테이블 생성 2개 · 외래 키 1개', { exact: true }).waitFor();
    await ddl.getByText('외래 키 의존 관계', { exact: true }).click();
    await ddl.getByRole('listitem').filter({ hasText: /Child.*→.*Parent/ }).waitFor();
    if (process.env.STACKPORT_TEST_MODEL_DDL_SCREENSHOT) {
      await ddl.screenshot({ path: process.env.STACKPORT_TEST_MODEL_DDL_SCREENSHOT });
    }
    await ddl.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
    const file = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
    const destination = path.join(root, 'model-generated.sqlite.sql');
    await file.getByLabel('새 SQL 파일 경로', { exact: true }).fill(destination);
    await file.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await ddl.getByRole('status').getByText(/SQL 파일 저장 완료/).waitFor();
    const generated = new DatabaseSync(':memory:');
    try {
      generated.exec(fs.readFileSync(destination, 'utf8'));
      assert.deepEqual(generated.prepare('PRAGMA table_info(Parent)').all().map(column => column.pk), [2, 1]);
      assert.equal(generated.prepare("SELECT count(*) AS count FROM pragma_index_list('Parent') WHERE origin = 'u'").get().count, 1);
      assert.equal(generated.prepare("SELECT partial FROM pragma_index_list('Parent') WHERE name = 'ix_parent_version'").get().partial, 1);
      assert.throws(() => generated.exec("INSERT INTO Child VALUES ('missing', 7)"), /FOREIGN KEY constraint failed/);
      generated.exec('INSERT INTO Parent (version) VALUES (7)');
      assert.equal(generated.prepare('SELECT code FROM Parent').get().code, 'New');
      generated.exec("INSERT INTO Child VALUES ('New', 7); UPDATE Parent SET version = 8;");
      assert.equal(generated.prepare('SELECT code FROM Child').get().code, null);
    } finally { generated.close(); }
    await ddl.getByRole('button', { name: '닫기', exact: true }).click();
    await editor(page).getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: 'Child' });
    await inspector(page).getByRole('button', { name: '속성 추가', exact: true }).click();
    await inspector(page).getByLabel('속성 이름', { exact: true }).last().fill('메모');
    await inspector(page).getByLabel('자료형', { exact: true }).last().fill('TEXT');
    await editor(page).getByRole('button', { name: '모델 비교', exact: true }).click();
    const comparison = page.getByRole('dialog', { name: '모델 비교', exact: true });
    const compare = comparison.getByRole('button', { name: '비교', exact: true });
    const addedColumn = comparison.getByRole('checkbox', { name: 'Child 메모 변경 SQL에 포함', exact: true });
    await compare.click();
    await addedColumn.waitFor();
    await comparison.getByLabel('비교 기준', { exact: true }).selectOption('sqlite');
    const profile = comparison.getByLabel('기준 SQLite 연결', { exact: true });
    await profile.selectOption(source.id);
    await compare.click();
    await addedColumn.check();
    await comparison.getByRole('button', { name: '변경 DDL 미리보기 (1개)', exact: true }).click();
    const changes = comparison.getByLabel('변경 SQL 원문', { exact: true });
    await changes.waitFor();
    if (process.env.STACKPORT_TEST_MODEL_COMPARE_SCREENSHOT) {
      await comparison.screenshot({ path: process.env.STACKPORT_TEST_MODEL_COMPARE_SCREENSHOT });
    }
    await comparison.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
    const patchFile = path.join(root, 'model-alter.sqlite.sql');
    await file.getByLabel('새 SQL 파일 경로', { exact: true }).fill(patchFile);
    await file.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await comparison.getByRole('status').getByText(/SQL 파일 저장 완료/).waitFor();
    const targetPath = path.join(root, 'alter-target.sqlite');
    fs.copyFileSync(database, targetPath);
    const altered = new DatabaseSync(targetPath);
    try {
      altered.exec(fs.readFileSync(patchFile, 'utf8'));
      assert.deepEqual(altered.prepare('PRAGMA table_info(Child)').all().map(column => column.name), ['code', 'version', '메모']);
      assert.equal(altered.prepare('SELECT code FROM Parent').get().code, 'fixture');
      assert.equal(altered.prepare('PRAGMA foreign_key_list(Child)').all().length, 2);
    } finally { altered.close(); }
    assert.deepEqual(fs.readFileSync(database), original);
    await profile.selectOption(applyProfile.id);
    await comparison.getByLabel('공통 기준 버전', { exact: true }).selectOption('1');
    await compare.click();
    await comparison.getByRole('row', { name: /열 · 메모 모델에서 변경/ }).waitFor();
    await addedColumn.check();
    await comparison.getByRole('button', { name: 'SQLite 적용 검토', exact: true }).click();
    const review = page.getByRole('dialog', { name: 'SQLite 모델 변경 적용', exact: true });
    await review.getByText(/SQLite 모델 적용 대상 · PROD/).waitFor();
    await review.getByText(/열 1개 추가/).waitFor();
    const backupPath = path.join(root, 'before-model-apply.sqlite');
    await review.getByLabel('대상 사전 백업 경로', { exact: true }).fill(backupPath);
    const apply = review.getByRole('button', { name: '백업 후 적용', exact: true });
    assert.equal(await apply.isDisabled(), true);
    await review.getByRole('checkbox', { name: '선택한 대상 백업과 SQL을 검토했습니다.', exact: true }).check();
    assert.equal(await apply.isDisabled(), true);
    await review.getByRole('textbox', { name: '운영 환경 확인', exact: true }).fill('PROD');
    if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
      await review.screenshot({ path: process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT });
    }
    await apply.click();
    await comparison.getByRole('status').getByText('테이블 1개 변경 적용 및 검증 완료', { exact: true }).waitFor();
    await comparison.getByRole('status').getByText('차이 0개 · 같은 엔터티 2개', { exact: true }).waitFor();
    await comparison.getByRole('status').getByText('충돌 0개', { exact: true }).waitFor();
    const beforeApply = new DatabaseSync(backupPath, { readOnly: true });
    const afterApply = new DatabaseSync(applyPath, { readOnly: true });
    try {
      assert.equal(beforeApply.prepare('SELECT * FROM Child').get().code, 'fixture');
      assert.equal(beforeApply.prepare('PRAGMA table_info(Child)').all().length, 2);
      assert.equal(afterApply.prepare('SELECT * FROM Child').get().code, 'fixture');
      assert.equal(afterApply.prepare('SELECT * FROM Child').get().메모, null);
      assert.equal(afterApply.prepare('PRAGMA foreign_key_list(Child)').all().length, 2);
    } finally { beforeApply.close(); afterApply.close(); }
    await comparison.getByRole('button', { name: '닫기', exact: true }).click();
    await editor(page).getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: 'Parent' });
    await inspector(page).locator('fieldset').filter({ has: page.locator('input[value="code"]') }).getByLabel('기본값 표현식').fill("'Other'");
    const constraints = inspector(page).getByRole('region', { name: '테이블 제약 조건', exact: true });
    await constraints.getByRole('button', { name: 'UNIQUE 제약 1 삭제', exact: true }).click();
    await constraints.getByRole('button', { name: 'CHECK 추가', exact: true }).click();
    await constraints.getByRole('textbox', { name: 'CHECK 조건', exact: true }).fill('version > 0');
    await editor(page).getByRole('button', { name: '모델 비교', exact: true }).click();
    await comparison.getByLabel('비교 기준', { exact: true }).selectOption('sqlite');
    await profile.selectOption(source.id);
    await compare.click();
    await comparison.getByRole('button', { name: '모델 병합', exact: true }).click();
    await comparison.getByRole('button', { name: /^Parent 정의가 다름/ }).click();
    await comparison.getByRole('checkbox', { name: 'Parent code 병합에 포함', exact: true }).check();
    await comparison.getByRole('checkbox', { name: 'Parent UNIQUE 병합에 포함', exact: true }).check();
    await comparison.getByRole('button', { name: '병합 미리보기', exact: true }).click();
    await comparison.getByRole('button', { name: '초안에 반영', exact: true }).click();
    await editor(page).getByRole('status').getByText('선택한 항목을 모델 초안에 병합했습니다.', { exact: true }).waitFor();
    const liveMerged = (await invoke('open_schema_model', { projectId, id: imported.id })).draft.document;
    const mergedParent = liveMerged.entities.find(entity => entity.name === 'Parent');
    assert.equal(mergedParent.columns.find(column => column.name === 'code').default_sql, "'New'");
    assert.ok(mergedParent.constraints.some(constraint => constraint.kind === 'unique' && constraint.name === 'uq_parent_version'));
    assert.ok(mergedParent.constraints.some(constraint => constraint.kind === 'check' && constraint.expression === 'version > 0'));
    assert.ok(liveMerged.entities.find(entity => entity.name === 'Child').columns.some(column => column.name === '메모'));
    await entityName(page).fill('Parent renamed');
    await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await editor(page).getByRole('status').getByText(/버전 2/).waitFor();
    assert.deepEqual(fs.readFileSync(database), original);
  });
}

async function verifyModelMerge(command, projectId) {
  const field = (name, primary_key = false) => ({ id: randomUUID(), name, data_type: 'INTEGER', required: false, primary_key });
  const entity = (name, ...columns) => ({ id: randomUUID(), name, columns });
  const child = entity('Child', field('parent'), field('메모'));
  const donorChild = entity('Child', field('parent'));
  const donorParent = entity('Parent', field('id', true));
  const relation = { id: randomUUID(), source: donorChild.id, target: donorParent.id, cardinality: 'many_to_one',
    identifying: false, optional: true, on_delete: 'CASCADE', fields: [{ source: donorChild.columns[0].id, target: donorParent.columns[0].id }] };
  const current = { format: 2, name: '병합할 모델', kind: 'physical', engine: 'sqlite', entities: [child], relationships: [] };
  const donor = { ...current, name: '병합 기준 모델', entities: [donorChild, donorParent], relationships: [relation] };
  const id = await command('create_schema_model', { projectId, document: current });
  const baseline = await command('create_schema_model', { projectId, document: donor });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /^병합할 모델 / }).click();
    await editor(page).getByRole('button', { name: '모델 비교', exact: true }).click();
    const comparison = page.getByRole('dialog', { name: '모델 비교', exact: true });
    await comparison.getByLabel('기준 모델', { exact: true }).selectOption(baseline);
    await comparison.getByRole('button', { name: '비교', exact: true }).click();
    await comparison.getByRole('button', { name: '모델 병합', exact: true }).click();
    await comparison.getByRole('checkbox', { name: 'Child → Parent (parent → id) 병합에 포함', exact: true }).check();
    const preview = comparison.getByRole('button', { name: '병합 미리보기', exact: true });
    await preview.click();
    await comparison.getByRole('alert').getByText(/Child → Parent 관계에 필요한 엔터티/).waitFor();
    await comparison.getByRole('button', { name: /^Parent 기준에만 있음/ }).click();
    await comparison.getByRole('checkbox', { name: 'Parent 엔터티 병합에 포함', exact: true }).check();
    await preview.click();
    const review = comparison.getByRole('region', { name: '초안에 반영할 항목', exact: true });
    await review.waitFor();
    assert.equal(await review.getByRole('listitem').count(), 2);
    assert.equal((await invoke('open_schema_model', { projectId, id })).draft, null);
    if (process.env.STACKPORT_TEST_MODEL_MERGE_SCREENSHOT) {
      await comparison.screenshot({ path: process.env.STACKPORT_TEST_MODEL_MERGE_SCREENSHOT });
    }
    await review.getByRole('button', { name: '초안에 반영', exact: true }).click();
    await editor(page).getByRole('status').getByText('선택한 항목을 모델 초안에 병합했습니다.', { exact: true }).waitFor();
    const merged = await invoke('open_schema_model', { projectId, id });
    assert.deepEqual(merged.document, current);
    const [keptChild, copiedParent] = merged.draft.document.entities;
    assert.deepEqual(keptChild, child);
    assert.notEqual(copiedParent.id, donorParent.id);
    assert.deepEqual(merged.draft.document.relationships[0].fields, [{ source: child.columns[0].id, target: copiedParent.columns[0].id }]);
    assert.equal(merged.draft.document.relationships[0].on_delete, 'CASCADE');
    await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await editor(page).getByRole('status').getByText(/버전 2/).waitFor();
    assert.deepEqual(await invoke('read_schema_model_version', { projectId, id, revision: 1 }), current);
    assert.deepEqual((await invoke('open_schema_model', { projectId, id: baseline })).document, donor);
  });
}

async function verifyDdlImport(projectId) {
  const source = path.join(root, 'model-source.sql');
  const sql = `CREATE TABLE public."Customer" ("ID" bigint PRIMARY KEY);
    CREATE TABLE public.orders (customer bigint, contact bigint);
    ALTER TABLE public.orders ADD FOREIGN KEY (customer) REFERENCES public."Customer"("ID") ON DELETE CASCADE;
    ALTER TABLE public.orders ADD FOREIGN KEY (contact) REFERENCES public.contacts(id);
    INSERT INTO public.orders VALUES (1, 2);`;
  fs.writeFileSync(source, sql);
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    const before = await invoke('list_schema_models', { projectId });
    await page.getByRole('button', { name: 'SQL DDL 가져오기', exact: true }).click();
    const file = page.getByRole('dialog', { name: 'SQL DDL 가져오기', exact: true });
    await file.getByLabel('SQL DDL 파일 경로').fill(source);
    await file.getByLabel('SQL 방언').selectOption('postgres');
    await file.getByRole('button', { name: '구조 읽기', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
    await preview.getByRole('status').getByText('테이블 2개 · 관계 1개', { exact: true }).waitFor();
    await preview.getByText('참조 대상을 확인할 수 없는 관계 1개 제외', { exact: true }).waitFor();
    await preview.getByText('모델로 옮기지 않은 SQL 문장 1개', { exact: true }).waitFor();
    assert.deepEqual(await invoke('list_schema_models', { projectId }), before);
    const customer = preview.getByRole('checkbox', { name: 'public."Customer"', exact: true });
    await customer.uncheck();
    await preview.getByText('선택 범위 밖의 관계 1개 제외', { exact: true }).waitFor();
    await customer.check();
    const name = 'DDL 가져온 모델';
    await preview.getByLabel('모델 이름', { exact: true }).fill(name);
    await preview.getByRole('button', { name: '모델 만들기', exact: true }).click();
    await editor(page).getByRole('heading', { name, exact: true }).waitFor();
    const { id } = (await invoke('list_schema_models', { projectId })).find(model => model.name === name);
    const { document } = await invoke('open_schema_model', { projectId, id });
    assert.equal(document.engine, 'postgres');
    assert.equal(document.entities.find(entity => entity.name === 'Customer').schema, 'public');
    assert.equal(document.relationships.length, 1);
    assert.equal(document.relationships[0].on_delete, 'CASCADE');
    assert.equal(fs.readFileSync(source, 'utf8'), sql);
    await verifySqlServerDdlImport(invoke, page, projectId);
    await verifyOracleDdlImport(invoke, page, projectId);
  });
}

async function verifySqlServerDdlImport(invoke, page, projectId) {
  const source = path.join(root, 'model-source-sqlserver.sql');
  const sql = "USE [Demo]\nGO\nCREATE TABLE [reports].[Parent] ([id] [bigint] IDENTITY(1,1) NOT NULL,\n"
    + "  [note] [nvarchar](40) NULL, CONSTRAINT [pk_parent] PRIMARY KEY CLUSTERED ([id] ASC)) ON [PRIMARY]\nGO\n"
    + "CREATE TABLE [dbo].[Child] ([parent_id] [bigint] NULL)\nGO\n"
    + "ALTER TABLE [dbo].[Child] WITH CHECK ADD CONSTRAINT [fk_parent] FOREIGN KEY ([parent_id])\n"
    + "  REFERENCES [reports].[Parent] ([id]) ON DELETE SET NULL\nGO\n"
    + "ALTER TABLE [reports].[Parent] ADD CONSTRAINT [df_note] DEFAULT (N'검토') FOR [note]\nGO\n"
    + "CREATE NONCLUSTERED INDEX [ix_note] ON [reports].[Parent] ([note] DESC) WHERE ([note] IS NOT NULL)\nGO\n";
  fs.writeFileSync(source, sql);
  const before = await invoke('list_schema_models', { projectId });
  await page.getByRole('button', { name: 'SQL DDL 가져오기', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'SQL DDL 가져오기', exact: true });
  await file.getByLabel('SQL DDL 파일 경로').fill(source);
  await file.getByLabel('SQL 방언').selectOption('sql_server');
  await file.getByRole('button', { name: '구조 읽기', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
  await preview.getByRole('status').getByText('테이블 2개 · 관계 1개', { exact: true }).waitFor();
  await preview.getByText('모델로 옮기지 않은 세부 옵션 3개', { exact: true }).waitFor();
  assert.deepEqual(await invoke('list_schema_models', { projectId }), before);
  const name = 'SQL Server 파일 모델';
  await preview.getByLabel('모델 이름', { exact: true }).fill(name);
  await preview.getByRole('button', { name: '모델 만들기', exact: true }).click();
  await editor(page).getByRole('heading', { name, exact: true }).waitFor();
  const { id } = (await invoke('list_schema_models', { projectId })).find(model => model.name === name);
  const { document } = await invoke('open_schema_model', { projectId, id });
  const parent = document.entities.find(entity => entity.name === 'Parent');
  assert.equal(document.engine, 'sql_server');
  assert.equal(parent.schema, 'reports');
  assert.equal(parent.columns[0].identity, 'by_default');
  assert.equal(parent.columns[1].default_sql, "(N'검토')");
  assert.equal(parent.indexes[0].columns[0].descending, true);
  assert.equal(parent.indexes[0].where_sql, '([note] IS NOT NULL)');
  assert.equal(document.relationships[0].on_delete, 'SET NULL');
  assert.equal(fs.readFileSync(source, 'utf8'), sql);
  await editor(page).getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
  const ddl = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
  const generated = ddl.getByLabel('생성 SQL 원문', { exact: true });
  assert.match(await generated.textContent(), /\[id\] bigint IDENTITY\(1, 1\) NOT NULL/);
  assert.match(await generated.textContent(), /ALTER TABLE \[dbo\]\.\[Child\].*ON DELETE SET NULL/);
  await ddl.getByRole('button', { name: '닫기', exact: true }).click();
}

async function verifyOracleDdlImport(invoke, page, projectId) {
  const source = path.join(root, 'model-source-oracle.sql');
  const sql = `SET DEFINE OFF
ALTER SESSION SET CURRENT_SCHEMA = billing;
CREATE TABLE orders (id NUMBER(12) GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "설명" VARCHAR2(60 CHAR) DEFAULT q'[배송; 확인]');
CREATE TABLE order_items (order_id NUMBER(12), line_no NUMBER(4),
  CONSTRAINT pk_items PRIMARY KEY (order_id, line_no));
ALTER TABLE order_items ADD CONSTRAINT fk_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE;
COMMENT ON COLUMN orders."설명" IS '사용자 설명';
CREATE INDEX ix_caption ON orders ("설명" DESC) TABLESPACE USERS;`;
  fs.writeFileSync(source, sql);
  await page.getByRole('button', { name: 'SQL DDL 가져오기', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'SQL DDL 가져오기', exact: true });
  await file.getByLabel('SQL DDL 파일 경로').fill(source);
  await file.getByLabel('SQL 방언').selectOption('oracle');
  await file.getByRole('button', { name: '구조 읽기', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
  await preview.getByRole('status').getByText('테이블 2개 · 관계 1개', { exact: true }).waitFor();
  await preview.getByText('모델로 옮기지 않은 세부 옵션 1개', { exact: true }).waitFor();
  const name = 'Oracle 파일 모델';
  await preview.getByLabel('모델 이름', { exact: true }).fill(name);
  await preview.getByRole('button', { name: '모델 만들기', exact: true }).click();
  await editor(page).getByRole('heading', { name, exact: true }).waitFor();
  const { id } = (await invoke('list_schema_models', { projectId })).find(model => model.name === name);
  const { document } = await invoke('open_schema_model', { projectId, id });
  const orders = document.entities.find(entity => entity.name === 'ORDERS');
  assert.equal(document.engine, 'oracle');
  assert.equal(orders.schema, 'BILLING');
  assert.equal(orders.columns[0].identity, 'always');
  assert.equal(orders.columns[1].data_type, 'VARCHAR2(60 CHAR)');
  assert.equal(orders.columns[1].default_sql, "Q'[배송; 확인]'");
  assert.equal(orders.columns[1].comment, '사용자 설명');
  assert.equal(orders.indexes[0].columns[0].descending, true);
  assert.equal(document.relationships[0].on_delete, 'CASCADE');
  assert.equal(fs.readFileSync(source, 'utf8'), sql);
  await editor(page).getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
  const ddl = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
  const generated = await ddl.getByLabel('생성 SQL 원문', { exact: true }).textContent();
  assert.match(generated, /"ID" NUMBER\(12\) GENERATED ALWAYS AS IDENTITY/);
  assert.match(generated, /COMMENT ON COLUMN "BILLING"\."ORDERS"\."설명" IS '사용자 설명'/);
  await ddl.getByRole('button', { name: '닫기', exact: true }).click();
}

async function verifyModelConversion(command, projectId) {
  const field = (name, data_type, primary_key, default_sql) => ({
    id: randomUUID(), name, data_type, primary_key, default_sql, required: false,
  });
  const original = {
    format: 1, kind: 'logical', name: '변환 원본',
    entities: [{ id: randomUUID(), name: 'invoice', columns: [
      field('id', 'INTEGER', true), field('amount', 'DomainMoney', false, '-1.25'),
      field('caption', 'VARCHAR(24)', false, "'송장'"),
    ] }],
    relationships: [],
  };
  const id = await command('create_schema_model', { projectId, document: original });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /^변환 원본 / }).click();
    await editor(page).getByLabel('모델 이름', { exact: true }).fill('변환할 원본 초안');
    const open = editor(page).getByRole('button', { name: '모델 변환', exact: true });
    const dialog = page.getByRole('dialog', { name: '모델 변환', exact: true });
    const prepare = dialog.getByRole('button', { name: '변환 미리보기', exact: true });
    const save = dialog.getByRole('button', { name: '변환 모델 저장', exact: true });
    const review = dialog.getByRole('checkbox', { name: '변환 후 달라지는 항목을 검토했습니다.', exact: true });
    await open.click();
    await dialog.getByLabel('변환 모델 이름').fill('PostgreSQL 변환본');
    await prepare.click();
    await dialog.getByRole('status').getByText(/수정 필요 1건/).waitFor();
    assert.equal(await save.isDisabled(), true);
    const count = (await invoke('list_schema_models', { projectId })).length;
    await dialog.getByLabel('invoice.amount 대상 자료형', { exact: true }).selectOption('NUMERIC');
    await dialog.getByText(/미리보기 갱신 필요/).waitFor();
    assert.equal(await save.isDisabled(), true);
    await prepare.click();
    await review.waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal((await invoke('list_schema_models', { projectId })).length, count);
    await review.check();
    if (process.env.STACKPORT_TEST_MODEL_CONVERSION_SCREENSHOT) {
      await dialog.screenshot({ path: process.env.STACKPORT_TEST_MODEL_CONVERSION_SCREENSHOT });
    }
    await save.click();
    await editor(page).getByRole('heading', { name: 'PostgreSQL 변환본', exact: true }).waitFor();
    const restored = await invoke('open_schema_model', { projectId, id });
    assert.equal(restored.revision, 1);
    assert.deepEqual(restored.document, JSON.parse(JSON.stringify(original)));
    assert.equal(restored.draft.document.name, '변환할 원본 초안');
    const pgEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'PostgreSQL 변환본');
    const pg = (await invoke('open_schema_model', { projectId, id: pgEntry.id })).document;
    assert.equal(pg.kind, 'physical');
    assert.equal(pg.engine, 'postgres');
    assert.deepEqual(pg.entities[0].columns.map(column => column.data_type), ['BIGINT', 'NUMERIC', 'VARCHAR(24)']);

    await open.click();
    await dialog.getByLabel('변환 모델 이름').fill('SQLite 변환본');
    await prepare.click();
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'SQLite 변환본', exact: true }).waitFor();
    const entry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'SQLite 변환본');
    const sqlite = (await invoke('open_schema_model', { projectId, id: entry.id })).document;
    assert.equal(sqlite.engine, 'sqlite');
    const ddl = await invoke('preview_schema_model_ddl', { document: sqlite, engine: 'sqlite' });
    const database = new DatabaseSync(':memory:');
    try {
      database.exec(ddl.sql);
      database.exec('INSERT INTO invoice (id) VALUES (1);');
      const record = database.prepare('SELECT amount, caption FROM invoice').get();
      assert.deepEqual([record.amount, record.caption], [-1.25, '송장']);
    } finally { database.close(); }

    await open.click();
    await dialog.getByLabel('대상 DB 엔진').selectOption('mysql');
    await dialog.getByLabel('변환 모델 이름').fill('MySQL 변환본');
    await prepare.click();
    assert.equal(await dialog.getByLabel('invoice.caption 대상 자료형', { exact: true }).locator('option').first().textContent(), 'LONGTEXT · 자동');
    await review.check();
    if (process.env.STACKPORT_TEST_MODEL_MYSQL_CONVERSION_SCREENSHOT) {
      await dialog.screenshot({ path: process.env.STACKPORT_TEST_MODEL_MYSQL_CONVERSION_SCREENSHOT });
    }
    await save.click();
    await editor(page).getByRole('heading', { name: 'MySQL 변환본', exact: true }).waitFor();
    const mysqlEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'MySQL 변환본');
    const mysql = (await invoke('open_schema_model', { projectId, id: mysqlEntry.id })).document;
    assert.equal(mysql.engine, 'mysql');
    assert.deepEqual(mysql.entities[0].columns.map(column => column.data_type), ['BIGINT', 'DECIMAL(65,30)', 'LONGTEXT']);
    assert.equal(mysql.entities[0].columns[2].default_sql, "'송장'");

    await open.click();
    await dialog.getByLabel('대상 DB 엔진').selectOption('maria_db');
    await dialog.getByLabel('변환 모델 이름').fill('MariaDB 변환본');
    await prepare.click();
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'MariaDB 변환본', exact: true }).waitFor();
    const mariaEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'MariaDB 변환본');
    const maria = (await invoke('open_schema_model', { projectId, id: mariaEntry.id })).document;
    assert.equal(maria.engine, 'maria_db');
    assert.deepEqual(maria.entities[0].columns, mysql.entities[0].columns);

    await library(page).getByRole('button', { name: /^PostgreSQL 변환본 / }).click();
    await open.click();
    await dialog.getByLabel('대상 DB 엔진').selectOption('sql_server');
    await dialog.getByLabel('변환 모델 이름').fill('SQL Server 변환본');
    await prepare.click();
    await review.waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal(await dialog.getByLabel('invoice.caption 대상 자료형', { exact: true }).locator('option').first().textContent(), 'NVARCHAR(24) · 자동');
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'SQL Server 변환본', exact: true }).waitFor();
    const sqlServerEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'SQL Server 변환본');
    const sqlServer = (await invoke('open_schema_model', { projectId, id: sqlServerEntry.id })).document;
    assert.equal(sqlServer.engine, 'sql_server');
    assert.deepEqual(sqlServer.entities[0].columns.map(column => column.data_type), ['BIGINT', 'DECIMAL(38,10)', 'NVARCHAR(24)']);
    assert.equal(sqlServer.entities[0].columns[2].default_sql, "N'송장'");
    assert.deepEqual((await invoke('open_schema_model', { projectId, id: pgEntry.id })).document, pg);

    await editor(page).getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
    const rendered = await preview.getByLabel('생성 SQL 원문', { exact: true }).textContent();
    assert.match(rendered, /\[caption\] NVARCHAR\(24\) NULL DEFAULT \(N''송장''\)/);
    const exportPath = path.join(root, 'sqlserver-model-conversion.sql');
    await preview.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
    const saveFile = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
    await saveFile.getByLabel('새 SQL 파일 경로', { exact: true }).fill(exportPath);
    await saveFile.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await preview.getByRole('status').getByText(/SQL 파일 저장 완료/).waitFor();
    assert.equal(fs.readFileSync(exportPath, 'utf8'), rendered);
    await preview.getByRole('button', { name: '닫기', exact: true }).click();

    await open.click();
    await dialog.getByLabel('변환 모델 이름').fill('SQL Server에서 PostgreSQL 변환본');
    await prepare.click();
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'SQL Server에서 PostgreSQL 변환본', exact: true }).waitFor();
    const backEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'SQL Server에서 PostgreSQL 변환본');
    const back = (await invoke('open_schema_model', { projectId, id: backEntry.id })).document;
    assert.equal(back.engine, 'postgres');
    assert.deepEqual(back.entities[0].columns.map(column => column.data_type), ['BIGINT', 'NUMERIC(38,10)', 'VARCHAR(24)']);
    assert.equal(back.entities[0].columns[2].default_sql, "'송장'");

    await library(page).getByRole('button', { name: /^PostgreSQL 변환본 / }).click();
    await open.click();
    await dialog.getByLabel('대상 DB 엔진').selectOption('oracle');
    await dialog.getByLabel('변환 모델 이름').fill('Oracle 변환본');
    await prepare.click();
    await review.waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal(await dialog.getByLabel('invoice.caption 대상 자료형', { exact: true }).locator('option').first().textContent(), 'VARCHAR2(24 CHAR) · 자동');
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'Oracle 변환본', exact: true }).waitFor();
    const oracleEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'Oracle 변환본');
    const oracle = (await invoke('open_schema_model', { projectId, id: oracleEntry.id })).document;
    assert.equal(oracle.engine, 'oracle');
    assert.deepEqual(oracle.entities[0].columns.map(column => column.data_type), ['NUMBER(19,0)', 'NUMBER', 'VARCHAR2(24 CHAR)']);
    assert.equal(oracle.entities[0].columns[2].default_sql, "'송장'");
    await editor(page).getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
    assert.match(await preview.getByLabel('생성 SQL 원문', { exact: true }).textContent(), /"caption" VARCHAR2\(24 CHAR\) DEFAULT '송장'/);
    await preview.getByRole('button', { name: '닫기', exact: true }).click();

    await open.click();
    await dialog.getByLabel('변환 모델 이름').fill('Oracle에서 PostgreSQL 변환본');
    await prepare.click();
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'Oracle에서 PostgreSQL 변환본', exact: true }).waitFor();
    const oracleBack = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'Oracle에서 PostgreSQL 변환본');
    const restoredOracle = (await invoke('open_schema_model', { projectId, id: oracleBack.id })).document;
    assert.deepEqual(restoredOracle.entities[0].columns.map(column => column.data_type), ['NUMERIC(19,0)', 'NUMERIC', 'VARCHAR(24)']);
    assert.equal(restoredOracle.entities[0].columns[2].default_sql, "'송장'");
    assert.deepEqual((await invoke('open_schema_model', { projectId, id: oracleEntry.id })).document, oracle);
    const convertedSql = await invoke('preview_schema_model_ddl', { document: restoredOracle, engine: 'postgres' });
    fs.writeFileSync(path.join(root, 'oracle-to-postgres.sql'), convertedSql.sql);

    await library(page).getByRole('button', { name: /^PostgreSQL 변환본 / }).click();
    await open.click();
    await dialog.getByLabel('대상 DB 엔진').selectOption('snowflake');
    await dialog.getByLabel('변환 모델 이름').fill('Snowflake 변환본');
    await prepare.click();
    await dialog.getByText(/표준 테이블의 기본 키, UNIQUE 및 외래 키는 선언 전용/).waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal(await dialog.getByLabel('invoice.amount 대상 자료형', { exact: true }).locator('option').first().textContent(), 'NUMBER(38,10) · 자동');
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'Snowflake 변환본', exact: true }).waitFor();
    const snowflakeEntry = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'Snowflake 변환본');
    const snowflake = (await invoke('open_schema_model', { projectId, id: snowflakeEntry.id })).document;
    assert.equal(snowflake.engine, 'snowflake');
    assert.deepEqual(snowflake.entities[0].columns.map(column => column.data_type), ['NUMBER(19,0)', 'NUMBER(38,10)', 'VARCHAR(24)']);
    assert.equal(snowflake.entities[0].columns[1].default_sql, '-1.25');
    await editor(page).getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
    assert.match(await preview.getByLabel('생성 SQL 원문', { exact: true }).textContent(), /"caption" VARCHAR\(24\) DEFAULT '송장'/);
    await preview.getByRole('button', { name: '닫기', exact: true }).click();

    await open.click();
    await dialog.getByLabel('변환 모델 이름').fill('Snowflake에서 PostgreSQL 변환본');
    await prepare.click();
    await review.check();
    await save.click();
    await editor(page).getByRole('heading', { name: 'Snowflake에서 PostgreSQL 변환본', exact: true }).waitFor();
    const snowflakeBack = (await invoke('list_schema_models', { projectId })).find(item => item.name === 'Snowflake에서 PostgreSQL 변환본');
    const restoredSnowflake = (await invoke('open_schema_model', { projectId, id: snowflakeBack.id })).document;
    assert.deepEqual(restoredSnowflake.entities[0].columns.map(column => column.data_type), ['NUMERIC(19,0)', 'NUMERIC(38,10)', 'VARCHAR(24)']);
    assert.equal(restoredSnowflake.entities[0].columns[2].default_sql, "'송장'");
    assert.deepEqual((await invoke('open_schema_model', { projectId, id: snowflakeEntry.id })).document, snowflake);
  });
}

async function verifyModelNaming(command, projectId) {
  const orders = { id: randomUUID(), name: 'Order', columns: [
    { id: randomUUID(), name: 'SELECT', data_type: 'INTEGER', required: true, primary_key: true },
  ] };
  const parent = { id: randomUUID(), name: 'tbl_parent', primary_key_name: 'key_parent', columns: [
    { id: randomUUID(), name: 'parent_id', data_type: 'INTEGER', required: true, primary_key: true },
  ] };
  const id = await command('create_schema_model', { projectId, document: {
    format: 2, kind: 'logical', name: '명명 검사 모델', entities: [orders, parent], relationships: [
      { id: randomUUID(), source: orders.id, target: parent.id, cardinality: 'many_to_one', identifying: false, optional: false,
        fields: [{ source: orders.columns[0].id, target: parent.columns[0].id }] },
    ],
  } });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    const settings = page.getByRole('button', { name: '명명 규칙', exact: true });
    const rules = page.getByRole('dialog', { name: '모델 명명 규칙', exact: true });
    await settings.click();
    const table = rules.getByRole('group', { name: '테이블', exact: true });
    await table.getByLabel('접두어', { exact: true }).fill('tbl_');
    await table.getByLabel('최대 글자 수', { exact: true }).fill('32');
    await table.getByLabel('대소문자', { exact: true }).selectOption('lower');
    await rules.getByRole('group', { name: '열', exact: true }).getByLabel('접미어', { exact: true }).fill('_id');
    await rules.getByRole('group', { name: '키', exact: true }).getByLabel('접두어', { exact: true }).fill('key_');
    await rules.getByRole('button', { name: '규칙 저장', exact: true }).click();
    await rules.waitFor({ state: 'hidden' });
    await settings.click();
    assert.equal(await table.getByLabel('접두어', { exact: true }).inputValue(), 'tbl_');
    await rules.getByRole('button', { name: '닫기', exact: true }).click();

    await library(page).getByRole('button', { name: /^명명 검사 모델 / }).click();
    const check = editor(page).getByRole('button', { name: '이름 검사', exact: true });
    await check.click();
    const report = page.getByRole('dialog', { name: '모델 이름 검사', exact: true });
    await report.getByRole('status').getByText('수정할 이름 4개', { exact: true }).waitFor();
    const findings = report.getByRole('table', { name: '이름 검사 결과', exact: true });
    assert.equal(await findings.getByText('PostgreSQL 예약어입니다.', { exact: true }).count(), 2);
    if (process.env.STACKPORT_TEST_MODEL_NAMING_SCREENSHOT) {
      await report.screenshot({ path: process.env.STACKPORT_TEST_MODEL_NAMING_SCREENSHOT });
    }
    await findings.getByRole('button', { name: 'Order', exact: true }).first().click();
    await entityName(page).fill('tbl_order');
    await inspector(page).getByLabel('속성 이름', { exact: true }).fill('order_id');
    await inspector(page).getByLabel('기본 키 이름', { exact: true }).fill('key_order');
    await editor(page).getByLabel('외래 키 이름', { exact: true }).fill('key_order_parent');
    await check.click();
    await report.getByRole('status').getByText('명명 규칙에 맞습니다.', { exact: true }).waitFor();
    await report.getByRole('button', { name: '닫기', exact: true }).click();
    await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await editor(page).getByRole('status').getByText(/버전 2/).waitFor();
    const document = (await invoke('open_schema_model', { projectId, id })).document;
    assert.equal(document.entities[0].primary_key_name, 'key_order');
    assert.equal(document.relationships[0].name, 'key_order_parent');
    const ddl = await invoke('preview_schema_model_ddl', { document, engine: 'sqlite' });
    assert.match(ddl.sql, /CONSTRAINT "key_order" PRIMARY KEY/);
    assert.match(ddl.sql, /CONSTRAINT "key_order_parent" FOREIGN KEY/);
  });
}

async function verifyModelBulkEdit(command, projectId) {
  const column = (name, primary_key) => ({ id: randomUUID(), name, data_type: 'integer', required: primary_key, primary_key });
  const orders = { id: randomUUID(), name: 'orders', columns: [column('Order', true), column('tracking_id', false)] };
  const lines = { id: randomUUID(), name: 'lines', columns: [column('Order', false)] };
  const relationship = { id: randomUUID(), source: lines.id, target: orders.id, cardinality: 'many_to_one', identifying: false, optional: true,
    fields: [{ source: lines.columns[0].id, target: orders.columns[0].id }] };
  const original = { format: 1, kind: 'physical', engine: 'postgres', name: '열 일괄 편집 검증',
    entities: [orders, lines], relationships: [relationship] };
  const id = await command('create_schema_model', { projectId, document: original });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /^열 일괄 편집 검증 / }).click();
    await editor(page).getByRole('button', { name: '열 일괄 편집', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '열 일괄 편집', exact: true });
    const field = dialog.getByLabel('orders.Order 열 이름', { exact: true });
    const openPreview = dialog.getByRole('button', { name: '변경 미리보기', exact: true });
    await field.fill('tracking_id');
    await openPreview.click();
    await dialog.getByRole('alert').getByText(/중복된 속성/).waitFor();
    await field.fill('Order');
    await dialog.getByRole('checkbox', { name: 'orders.Order 선택', exact: true }).check();
    await dialog.getByLabel('테이블', { exact: true }).selectOption(lines.id);
    await dialog.getByRole('checkbox', { name: 'lines.Order 선택', exact: true }).check();
    const apply = dialog.getByRole('button', { name: '선택에 적용', exact: true });
    await apply.click();
    await dialog.getByText('열 2개에 명명 규칙을 적용했습니다.', { exact: true }).waitFor();
    await dialog.getByLabel('선택한 열에 적용', { exact: true }).selectOption('type');
    await dialog.getByLabel('일괄 자료형', { exact: true }).fill('bigint');
    await apply.click();
    await dialog.getByLabel('선택한 열에 적용', { exact: true }).selectOption('comment');
    const comment = "연결 기준 '주문'\\경로\n두 번째 줄";
    await dialog.getByLabel('일괄 주석', { exact: true }).fill(comment);
    await apply.click();
    await dialog.getByLabel('테이블', { exact: true }).selectOption('');
    await dialog.getByLabel('lines.Order 필수', { exact: true }).check();
    if (process.env.STACKPORT_TEST_MODEL_BULK_SCREENSHOT) {
      await dialog.screenshot({ path: process.env.STACKPORT_TEST_MODEL_BULK_SCREENSHOT });
    }
    await openPreview.click();
    const review = page.getByRole('dialog', { name: '일괄 편집 검토', exact: true });
    await review.getByText('연결된 관계 1개의 자료형과 필수 조건을 확인하세요.', { exact: true }).waitFor();
    assert.equal(await review.getByRole('cell', { name: 'bigint', exact: true }).count(), 2);
    assert.equal((await invoke('open_schema_model', { projectId, id })).draft, null);
    await review.getByRole('button', { name: '편집으로 돌아가기', exact: true }).click();
    assert.equal(await field.inputValue(), 'Order_id');
    await openPreview.click();
    await review.getByRole('button', { name: '초안에 반영', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const opened = await invoke('open_schema_model', { projectId, id });
    assert.deepEqual(opened.document, original);
    assert.equal(opened.revision, 1);
    const next = opened.draft.document;
    assert.deepEqual(next.relationships, [relationship]);
    for (const [index, entity] of next.entities.entries()) {
      assert.equal(entity.columns[0].id, original.entities[index].columns[0].id);
      assert.equal(entity.columns[0].name, 'Order_id');
      assert.equal(entity.columns[0].data_type, 'bigint');
      assert.equal(entity.columns[0].comment, comment);
    }
    assert.equal(next.entities[1].columns[0].required, true);
    assert.deepEqual(next.entities[0].columns[1], orders.columns[1]);
    await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await editor(page).getByRole('status').getByText('버전 2 저장 완료', { exact: true }).waitFor();
    const saved = await invoke('open_schema_model', { projectId, id });
    assert.deepEqual(saved.document, next);
    const ddl = await invoke('preview_schema_model_ddl', { document: saved.document, engine: 'postgres' });
    assert.match(ddl.sql, /COMMENT ON COLUMN "public"\."orders"\."Order_id" IS E'연결 기준 ''주문''\\\\경로\n두 번째 줄';/);
    await verifyModelDictionary(page, orders.id);
  });
}

async function verifyModelDictionary(page, entityId) {
  await editor(page).getByRole('button', { name: '데이터 사전', exact: true }).click();
  const dictionary = page.getByRole('dialog', { name: '모델 데이터 사전', exact: true });
  const source = dictionary.getByLabel('문서 원본', { exact: true });
  const scope = dictionary.getByLabel('문서 범위', { exact: true });
  const format = dictionary.getByLabel('파일 형식', { exact: true });
  const preview = dictionary.frameLocator('iframe[title="데이터 사전 문서"]');
  const save = dictionary.getByRole('button', { name: '새 파일에 저장', exact: true });
  const selectPath = dictionary.getByLabel('새 파일 경로', { exact: true });
  const status = dictionary.getByText('데이터 사전을 저장했습니다.', { exact: true });
  await preview.getByText(/물리 모델 · PostgreSQL · 버전 2/).waitFor();
  await preview.getByRole('cell', { name: /두 번째 줄/ }).first().waitFor();
  await source.selectOption('1');
  await preview.getByText(/물리 모델 · PostgreSQL · 버전 1/).waitFor();
  assert.equal(await preview.getByText(/두 번째 줄/).count(), 0);
  await source.selectOption('');
  await scope.selectOption(entityId);
  await preview.getByText(/버전 2 · 엔터티 1개 · 열 2개 · 관계 1개/).waitFor();
  assert.equal(await preview.getByRole('heading', { name: 'lines', exact: true }).count(), 0);
  await preview.getByRole('cell', { name: 'lines → orders', exact: true }).waitFor();
  if (process.env.STACKPORT_TEST_DICTIONARY_SCREENSHOT) {
    await dictionary.screenshot({ path: process.env.STACKPORT_TEST_DICTIONARY_SCREENSHOT });
  }

  for (const [choice, extension] of [['markdown', 'md'], ['html', 'html'], ['csv', 'csv'], ['pdf', 'pdf']]) {
    await format.selectOption(choice);
    const destination = path.join(root, `model-dictionary.${extension}`);
    await selectPath.fill(destination);
    await save.click();
    await status.or(dictionary.getByRole('form', { name: '데이터 사전 저장' }).getByRole('alert')).waitFor({ timeout: 70000 });
    assert.equal(await status.isVisible(), true, await dictionary.ariaSnapshot());
    const bytes = fs.readFileSync(destination);
    const text = bytes.toString('utf8');
    if (extension === 'pdf') {
      assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
      assert.ok(bytes.length > 2_000);
      if (process.env.STACKPORT_TEST_DICTIONARY_PDF) fs.copyFileSync(destination, process.env.STACKPORT_TEST_DICTIONARY_PDF);
    } else {
      assert.match(text, /두 번째 줄/);
      assert.match(text, /bigint/);
      if (choice !== 'csv') assert.match(text, /lines → orders/);
    }
  }
  const exportPath = path.join(root, 'model-dictionary.html');
  const contents = fs.readFileSync(exportPath);
  await format.selectOption('html');
  await selectPath.fill(exportPath);
  await save.click();
  await dictionary.getByRole('alert').getByText(/같은 이름의 파일/).waitFor();
  assert.deepEqual(fs.readFileSync(exportPath), contents);
  await dictionary.getByRole('button', { name: '닫기', exact: true }).click();
}

async function verifyDiagramExport(command, projectId) {
  const names = ['계정', '주문', '상품', '결제', '주소', '기록'];
  const entities = names.map(name => ({ id: randomUUID(), name, columns: ['id', 'tenant', 'parent_id', 'name', 'email', 'created_at', 'updated_at']
    .map((name, index) => ({ id: randomUUID(), name, data_type: index < 3 ? 'BIGINT' : 'VARCHAR(128)',
      required: index < 2, primary_key: index < 2, ...(index < 2 && { primary_key_position: index + 1 }) })) }));
  const connect = (source, target, name, cardinality = 'many_to_one') => ({ id: randomUUID(), source: entities[source].id, target: entities[target].id,
    name, cardinality, identifying: false, optional: false, on_delete: 'CASCADE', fields: [
      { source: entities[source].columns[2].id, target: entities[target].columns[0].id },
      { source: entities[source].columns[1].id, target: entities[target].columns[1].id },
    ] });
  await command('create_schema_model', { projectId, document: { format: 2, kind: 'logical', name: '거래 & 정산 ERD', entities,
    relationships: [connect(1, 0, 'fk_account'), connect(1, 1, 'fk_previous_order'), connect(3, 1, 'fk_order')] } });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /^거래 & 정산 ERD / }).click();
    await editor(page).getByRole('button', { name: '관계도 내보내기', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '관계도 내보내기', exact: true });
    const format = dialog.getByLabel('파일 형식', { exact: true });
    const pathField = dialog.getByLabel('새 파일 경로', { exact: true });
    const preview = dialog.getByRole('img', { name: '거래 & 정산 ERD 관계도', exact: true });
    const all = dialog.getByRole('status').getByText(/테이블 6개 · 관계 3개/);
    await all.waitFor();
    const scope = dialog.getByLabel('관계도 범위', { exact: true });
    await scope.selectOption('selected');
    await dialog.getByRole('status').getByText(/테이블 2개 · 관계 1개/).waitFor();
    await scope.selectOption('all');
    await all.waitFor();
    const size = await preview.evaluate(async image => { await image.decode(); return [image.naturalWidth, image.naturalHeight]; });
    assert.ok(size[0] > 400 && size[1] > 300);
    await dialog.getByRole('button', { name: '실제 크기', exact: true }).click();
    await dialog.getByRole('button', { name: '실제 크기', exact: true, pressed: true }).waitFor();
    await dialog.getByRole('button', { name: '실제 크기', exact: true }).click();
    if (process.env.STACKPORT_TEST_ERD_DIR) await dialog.screenshot({ path: path.join(process.env.STACKPORT_TEST_ERD_DIR, 'stackport-erd-export.png') });

    const save = async extension => {
      await format.selectOption(extension);
      if (extension === 'png') await dialog.getByLabel('PNG 배율', { exact: true }).selectOption('3');
      const destination = path.join(root, `model-erd.${extension}`);
      await pathField.fill(destination);
      await dialog.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
      const saved = dialog.getByText('관계도를 저장했습니다.', { exact: true });
      await saved.or(dialog.getByRole('alert')).waitFor({ timeout: 70000 });
      assert.equal(await saved.isVisible(), true, await dialog.ariaSnapshot());
      if (process.env.STACKPORT_TEST_ERD_DIR) fs.copyFileSync(destination, path.join(process.env.STACKPORT_TEST_ERD_DIR, `stackport-model-erd.${extension}`));
      return fs.readFileSync(destination);
    };
    const svg = (await save('svg')).toString('utf8');
    assert.match(svg, /거래 &amp; 정산 ERD/);
    assert.match(svg, /fk_previous_order/);
    assert.match(svg, /parent_id → id, tenant → tenant/);
    assert.match(svg, /기록/);
    assert.equal(await page.evaluate(svg => new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror') === null, svg), true);
    const png = await save('png');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], size.map(dimension => dimension * 3));
    const pdf = await save('pdf');
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pdf.length > 3000);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await editor(page).getByRole('button', { name: '스키마 분석', exact: true }).click();
    const analysis = page.getByRole('dialog', { name: '스키마 분석', exact: true });
    await analysis.getByRole('button', { name: '고립 테이블 3', exact: true }).waitFor();
    await analysis.getByRole('button', { name: '기록 관계도에서 보기', exact: true }).click();
    await analysis.waitFor({ state: 'hidden' });
    assert.equal(await editor(page).getByLabel('편집할 엔터티', { exact: true }).inputValue(), entities[5].id);
  });
}

async function verifySqliteAnalysis(command, projectId) {
  const database = path.join(root, 'sqlite-analysis.sqlite');
  const sqlite = new DatabaseSync(database);
  sqlite.exec(`PRAGMA foreign_keys=OFF;
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE SET NULL,
      "item_id" INTEGER, "ItemId" INTEGER);
    CREATE TABLE orphan_table (note TEXT);
    CREATE TABLE missing_ref (id INTEGER REFERENCES missing_table(id));
    INSERT INTO child (id, parent_id) VALUES (9007199254740993, 7);`);
  sqlite.close();
  const original = fs.readFileSync(database);
  await command('create_sqlite_profile', { projectId, name: 'SQLite 분석 원본', path: database, environment: 'DEV' });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await page.getByRole('button', { name: '데이터베이스', exact: true }).click();
    await page.getByRole('button', { name: 'SQLite 분석 원본 DEV', exact: true }).click();
    await page.getByRole('button', { name: '관계도', exact: true }).click();
    const diagram = page.getByRole('dialog', { name: 'SQLite 관계도', exact: true });
    const open = diagram.getByRole('button', { name: '스키마 분석', exact: true });
    await open.click();
    const analysis = page.getByRole('dialog', { name: '스키마 분석', exact: true });
    await analysis.getByText('필수 열과 삭제 SET NULL 충돌', { exact: true }).waitFor();
    await analysis.getByText('참조 대상 테이블을 확인할 수 없음', { exact: true }).waitFor();
    if (process.env.STACKPORT_TEST_ANALYSIS_SCREENSHOT) await analysis.screenshot({ path: process.env.STACKPORT_TEST_ANALYSIS_SCREENSHOT });
    await analysis.getByRole('button', { name: /^중복 이름 / }).click();
    await analysis.getByText('한 테이블의 유사 열 이름', { exact: true }).waitFor();
    await analysis.getByLabel('분석 결과 검색', { exact: true }).fill('ItemId');
    await analysis.getByRole('status').getByText('1건', { exact: true }).waitFor();
    await analysis.getByLabel('분석 결과 검색', { exact: true }).clear();
    await analysis.getByRole('button', { name: /^고립 테이블 / }).click();
    await analysis.getByRole('button', { name: 'orphan_table 관계도에서 보기', exact: true }).click();
    await analysis.waitFor({ state: 'hidden' });
    await diagram.getByRole('complementary', { name: '관계도 테이블 목록', exact: true })
      .getByRole('button', { name: 'orphan_table', exact: true, pressed: true }).waitFor();
    await open.click();
    await analysis.getByRole('button', { name: '외래 키 데이터 검사', exact: true }).click();
    await analysis.getByLabel('검사할 테이블', { exact: true }).selectOption('child');
    await analysis.getByRole('button', { name: '외래 키 검사 실행', exact: true }).click();
    await analysis.getByRole('status').getByText('child · 외래 키 위반 1건', { exact: true }).waitFor();
    const errors = analysis.getByRole('table', { name: '외래 키 위반 행', exact: true });
    await errors.getByRole('cell', { name: '9007199254740993', exact: true }).waitFor();
    await errors.getByRole('cell', { name: 'parent', exact: true }).waitFor();
    assert.deepEqual(fs.readFileSync(database), original);
  });
}

async function verifyModelLayout(command, projectId) {
  const entities = ['accounts', 'orders', 'history'].map(name => ({ id: randomUUID(), name,
    columns: [{ id: randomUUID(), name: 'id', data_type: 'INTEGER', primary_key: true, required: true }] }));
  const id = await command('create_schema_model', { projectId, document: { format: 1, name: '배치 검증 모델', kind: 'logical', entities,
    relationships: [1, 2].map(source => ({ id: randomUUID(), source: entities[source].id, target: entities[source - 1].id, cardinality: 'many_to_one',
      identifying: false, optional: false, fields: [{ source: entities[source].columns[0].id, target: entities[source - 1].columns[0].id }] })) } });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /^배치 검증 모델 / }).click();
    const open = editor(page).getByRole('button', { name: '관계도 배치 편집', exact: true });
    await open.click();
    const layout = page.getByRole('dialog', { name: '관계도 배치 편집', exact: true });
    const canvas = layout.getByRole('region', { name: '편집할 관계도 캔버스', exact: true });
    const item = layout.getByLabel('편집할 항목', { exact: true });
    const pages = layout.getByLabel('페이지', { exact: true });
    await layout.getByLabel('확대', { exact: true }).selectOption('1');
    const accounts = canvas.getByRole('button', { name: 'accounts', exact: true });
    const bounds = await accounts.boundingBox();
    assert.ok(bounds);
    await page.mouse.move(bounds.x + 30, bounds.y + 14);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 80, bounds.y + 16, { steps: 6 });
    await canvas.locator('line.model-layout-guide').first().waitFor({ state: 'attached' });
    await page.mouse.up();
    assert.equal(await layout.getByLabel('X 좌표', { exact: true }).inputValue(), '88');
    assert.equal(await layout.getByLabel('Y 좌표', { exact: true }).inputValue(), '48');

    await layout.getByRole('button', { name: '그룹 추가', exact: true }).click();
    await layout.getByLabel('그룹 이름', { exact: true }).fill('업무 모델');
    await layout.getByRole('group', { name: '그룹 구성원', exact: true }).getByRole('checkbox', { name: 'orders', exact: true }).check();
    await layout.getByLabel('색상', { exact: true }).selectOption('blue');
    const group = canvas.getByRole('button', { name: '업무 모델', exact: true });
    await group.press('ArrowRight');
    await item.selectOption(`node/${entities[0].id}`);
    assert.equal(await layout.getByLabel('X 좌표', { exact: true }).inputValue(), '96');
    await item.selectOption(`node/${entities[1].id}`);
    assert.equal(await layout.getByLabel('X 좌표', { exact: true }).inputValue(), '326');

    await layout.getByRole('button', { name: '주석 추가', exact: true }).click();
    await layout.getByLabel('주석 내용', { exact: true }).fill('주문 처리 메모\n검토 단계');
    await layout.getByLabel('X 좌표', { exact: true }).fill('320');
    const settings = layout.getByRole('button', { name: '페이지와 레이어', exact: true });
    await settings.click();
    await layout.getByRole('button', { name: '레이어 추가', exact: true }).click();
    await layout.getByLabel('레이어 1 이름', { exact: true }).fill('검토 레이어');
    await layout.getByRole('button', { name: '항목 속성', exact: true }).click();
    await layout.getByLabel('레이어', { exact: true }).selectOption({ label: '검토 레이어' });
    await settings.click();
    const visible = layout.getByRole('checkbox', { name: '검토 레이어 표시', exact: true });
    const annotation = canvas.getByText(/주문 처리 메모/);
    await visible.uncheck();
    await annotation.waitFor({ state: 'hidden' });
    await visible.check();
    await annotation.waitFor();

    const firstPage = await pages.inputValue();
    await layout.getByRole('button', { name: '페이지 추가', exact: true }).click();
    const secondPage = await pages.inputValue();
    await layout.getByLabel('현재 페이지 이름', { exact: true }).fill('이력 화면');
    await pages.selectOption(firstPage);
    await layout.getByRole('button', { name: '항목 속성', exact: true }).click();
    await item.selectOption(`node/${entities[2].id}`);
    await layout.getByLabel('항목 페이지', { exact: true }).selectOption(secondPage);
    await canvas.getByRole('button', { name: 'history', exact: true }).waitFor();
    assert.equal(await accounts.count(), 0);
    await layout.getByText('다른 페이지로 연결된 관계 1개', { exact: true }).click();
    await layout.getByRole('button', { name: 'history → orders', exact: true }).click();
    assert.equal(await pages.inputValue(), firstPage);
    await group.waitFor();
    await annotation.waitFor();
    if (process.env.STACKPORT_TEST_MODEL_LAYOUT_SCREENSHOT) {
      await item.selectOption((await item.locator('option').filter({ hasText: '주문 처리 메모' }).getAttribute('value')));
      await layout.screenshot({ path: process.env.STACKPORT_TEST_MODEL_LAYOUT_SCREENSHOT });
    }
    assert.equal((await invoke('open_schema_model', { projectId, id })).draft, null);
    await layout.getByRole('button', { name: '배치 반영', exact: true }).click();
    await layout.waitFor({ state: 'hidden' });
    const saved = await invoke('open_schema_model', { projectId, id });
    assert.equal(saved.draft.document.diagram.nodes.find(item => item.entity === entities[2].id).page, secondPage);
    assert.equal(saved.draft.document.diagram.groups[0].name, '업무 모델');
    assert.equal(saved.draft.document.diagram.groups[0].color, 'blue');
    assert.equal(saved.draft.document.diagram.notes[0].text, '주문 처리 메모\n검토 단계');
    assert.equal(saved.draft.document.diagram.notes[0].layer, saved.draft.document.diagram.layers[0].id);
    assert.equal(saved.draft.document.diagram.nodes.find(item => item.entity === entities[0].id).x, 96);
    await editor(page).getByRole('region', { name: '저장된 배치 캔버스', exact: true }).getByText('업무 모델', { exact: true }).waitFor();
    await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await editor(page).getByText('버전 2 저장 완료', { exact: true }).waitFor();
    await editor(page).getByRole('button', { name: '모델 닫기', exact: true }).click();
    await editor(page).waitFor({ state: 'hidden' });
    await library(page).getByRole('button', { name: /^배치 검증 모델 / }).click();
    await open.click();
    await group.waitFor();
    assert.equal(await pages.locator('option').count(), 2);
    await layout.getByRole('button', { name: '닫기', exact: true }).click();
    await editor(page).getByRole('button', { name: '관계도 내보내기', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '관계도 내보내기', exact: true });
    const mode = dialog.getByLabel('관계도 배치', { exact: true });
    const outputPage = dialog.getByLabel('출력 페이지', { exact: true });
    const format = dialog.getByLabel('파일 형식', { exact: true });
    const image = dialog.getByRole('img', { name: '배치 검증 모델 관계도', exact: true });
    const artifacts = process.env.STACKPORT_TEST_ERD_DIR;
    const stats = dialog.getByRole('status').getByText(/테이블 3개 · 관계 2개/);
    await stats.waitFor();
    assert.equal(await mode.inputValue(), 'saved');
    assert.equal(await outputPage.inputValue(), '');
    await image.evaluate(image => image.decode());
    if (artifacts) await dialog.screenshot({ path: path.join(artifacts, 'stackport-saved-layout-export.png') });
    const save = async (extension, name) => {
      await format.selectOption(extension);
      const destination = path.join(root, `saved-layout-${name}.${extension}`);
      await dialog.getByLabel('새 파일 경로', { exact: true }).fill(destination);
      await dialog.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
      const saved = dialog.getByText('관계도를 저장했습니다.', { exact: true });
      await saved.or(dialog.getByRole('alert')).waitFor({ timeout: 70000 });
      assert.equal(await saved.isVisible(), true, await dialog.ariaSnapshot());
      if (artifacts) fs.copyFileSync(destination, path.join(artifacts, path.basename(destination)));
      return fs.readFileSync(destination);
    };
    const svg = (await save('svg', 'all')).toString('utf8');
    assert.match(svg, /translate\(96 48\)/);
    assert.match(svg, /data-tone="blue"><title>업무 모델<\/title>/);
    assert.match(svg, />주문 처리 메모<\/text>/);
    assert.match(svg, />검토 단계<\/text>/);
    assert.match(svg, /history \(이력 화면\) → orders \(페이지 1\)/);
    await format.selectOption('pdf');
    await dialog.getByText('인쇄용 벡터 관계도 · 2페이지', { exact: true }).waitFor();
    assert.equal((await save('pdf', 'all')).subarray(0, 5).toString(), '%PDF-');

    await outputPage.selectOption(secondPage);
    await dialog.getByRole('status').getByText(/테이블 1개 · 관계 1개/).waitFor();
    const single = (await save('svg', 'history')).toString('utf8');
    assert.match(single, /이력 화면/);
    assert.doesNotMatch(single, /translate\(96 48\)|업무 모델|주문 처리 메모/);
    const size = await image.evaluate(async image => { await image.decode(); return [image.naturalWidth, image.naturalHeight]; });
    const png = await save('png', 'history');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], size.map(dimension => dimension * 2));
    await mode.selectOption('auto');
    await stats.waitFor();
    assert.equal(await outputPage.count(), 0);
    await dialog.getByLabel('관계도 범위', { exact: true }).selectOption('selected');
    await dialog.getByRole('status').getByText(/테이블 2개 · 관계 1개/).waitFor();
  });
}

async function verifyModelArchive(command, projectId) {
  const target = await command('create_project', { name: '모델 교환 대상' });
  const definition = { format: 1, kind: 'logical', name: '공유 모델 최초', relationships: [], entities: [
    { id: randomUUID(), name: 'account', columns: [{ id: randomUUID(), name: 'id', data_type: 'INTEGER', required: true, primary_key: true }] },
  ] };
  const sourceId = await command('create_schema_model', { projectId, document: definition });
  await command('save_schema_model', { projectId, id: sourceId, expected: 1, stamp: null, document: { ...definition, name: '공유 모델 최신' } });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    await library(page).getByRole('button', { name: /^공유 모델 최신 / }).click();
    await editor(page).getByLabel('모델 이름', { exact: true }).fill('공유 모델 초안');
    await inspector(page).getByLabel('열 주석', { exact: true }).fill('인계 검토용\n다음 작업에서 확인');
    await editor(page).getByRole('button', { name: '모델 파일 내보내기', exact: true }).click();
    const exportDialog = page.getByRole('dialog', { name: '모델 파일 내보내기', exact: true });
    const scope = exportDialog.getByLabel('내보낼 버전', { exact: true });
    const include = exportDialog.getByRole('checkbox', { name: '편집 중인 초안 포함', exact: true });
    const destination = exportDialog.getByLabel('새 모델 파일 경로', { exact: true });
    const save = exportDialog.getByRole('button', { name: '새 파일에 저장', exact: true });
    const stored = exportDialog.getByText('모델 파일을 저장했습니다.', { exact: true });
    await scope.selectOption('1');
    assert.equal(await include.isDisabled(), true);
    const single = path.join(root, 'model-v1.spmodel.json');
    await destination.fill(single);
    await save.click();
    await stored.waitFor();
    const snapshot = JSON.parse(fs.readFileSync(single, 'utf8'));
    assert.deepEqual(snapshot.versions.map(item => item.revision), [1]);
    assert.equal(snapshot.draft, undefined);

    await scope.selectOption('');
    await include.check();
    const bundlePath = path.join(root, 'model-history.spmodel.json');
    await destination.fill(bundlePath);
    await save.click();
    await stored.waitFor();
    const archive = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    assert.deepEqual(archive.versions.map(item => item.revision), [1, 2]);
    assert.equal(archive.draft.base_revision, 2);
    assert.equal(archive.draft.document.name, '공유 모델 초안');
    await exportDialog.getByRole('button', { name: '닫기', exact: true }).click();
    await editor(page).getByRole('button', { name: '모델 닫기', exact: true }).click();
    await confirm(page).getByRole('button', { name: '초안 보관', exact: true }).click();
    await editor(page).waitFor({ state: 'hidden' });
    const sourceDraft = (await invoke('open_schema_model', { projectId, id: sourceId })).draft;

    await page.getByLabel('프로젝트', { exact: true }).selectOption(target.id);
    await page.getByRole('button', { name: '모델 파일 가져오기', exact: true }).click();
    const importDialog = page.getByRole('dialog', { name: '모델 파일 가져오기', exact: true });
    const input = importDialog.getByLabel('모델 파일 경로', { exact: true });
    await input.fill(bundlePath);
    await importDialog.getByRole('button', { name: '파일 미리보기', exact: true }).click();
    const history = importDialog.getByRole('table', { name: '가져올 버전 이력', exact: true });
    await history.getByRole('rowheader', { name: '공유 모델 최신', exact: true }).waitFor();
    assert.equal(await history.getByRole('row').count(), 3);
    if (process.env.STACKPORT_TEST_MODEL_ARCHIVE_SCREENSHOT) await importDialog.screenshot({ path: process.env.STACKPORT_TEST_MODEL_ARCHIVE_SCREENSHOT });
    assert.equal((await invoke('list_schema_models', { projectId: target.id })).length, 0);

    fs.appendFileSync(bundlePath, '\n');
    const importFile = importDialog.getByRole('button', { name: '새 모델로 가져오기', exact: true });
    await importFile.click();
    await importDialog.getByRole('alert').getByText(/미리보기 이후 모델 파일이 변경/).waitFor();
    assert.equal((await invoke('list_schema_models', { projectId: target.id })).length, 0);
    await importDialog.getByRole('button', { name: '파일 다시 확인', exact: true }).click();
    await history.waitFor();
    await importFile.click();
    await editor(page).getByRole('heading', { name: '공유 모델 초안', exact: true }).waitFor();
    const [copy] = await invoke('list_schema_models', { projectId: target.id });
    assert.notEqual(copy.id, sourceId);
    const reopened = await invoke('open_schema_model', { projectId: target.id, id: copy.id });
    assert.equal(reopened.revision, 2);
    assert.notEqual(reopened.draft.stamp, sourceDraft.stamp);
    assert.deepEqual(reopened.draft.document, sourceDraft.document);
    const savedHistory = await invoke('list_schema_model_versions', { projectId: target.id, id: copy.id });
    assert.deepEqual(savedHistory, await invoke('list_schema_model_versions', { projectId, id: sourceId }));
  });
}

async function verifyModelGlossary(command, projectId) {
  await command('create_schema_model', { projectId, document: {
    format: 2, kind: 'logical', name: '용어 검사 모델', relationships: [],
    entities: [{ id: randomUUID(), name: 'tbl_prospect', columns: ['oldClient_id', 'legacyCustomer_id'].map(name =>
      ({ id: randomUUID(), name, data_type: 'TEXT', required: false, primary_key: false })) }],
  } });
  await withSecondDesktopInstance(root, async (invoke, page) => {
    await enterModels(page);
    const open = page.getByRole('button', { name: '용어집', exact: true });
    const glossary = page.getByRole('dialog', { name: '모델 용어집', exact: true });
    const editButton = glossary.getByRole('button', { name: '고객 코드 용어 편집', exact: true });
    const add = async (standard, prohibited, definition) => {
      await glossary.getByRole('button', { name: '용어 추가', exact: true }).click();
      const edit = page.getByRole('dialog', { name: '용어 추가', exact: true });
      await edit.getByLabel('용어', { exact: true }).fill('고객 코드');
      await edit.getByLabel('도메인', { exact: true }).fill('고객 관리');
      await edit.getByLabel('표준명', { exact: true }).fill(standard);
      await edit.getByLabel('자료형', { exact: true }).fill('VARCHAR(24)');
      await edit.getByLabel('정의', { exact: true }).fill(definition);
      await edit.getByLabel('금지어 목록', { exact: true }).fill(prohibited);
      await edit.getByRole('button', { name: '용어 저장', exact: true }).click();
      await edit.waitFor({ state: 'hidden' });
    };
    await open.click();
    await glossary.getByRole('button', { name: '작업 공간 공통', exact: true }).click();
    await add('customer_id', 'old_client', '고객의 공통 식별자');
    await editButton.waitFor();
    await glossary.getByRole('button', { name: '프로젝트', exact: true }).click();
    await add('account_id', 'legacy_customer', '프로젝트에서 사용하는 고객 구분 코드');
    const search = glossary.getByRole('searchbox', { name: '용어 검색', exact: true });
    await search.fill('legacy_customer');
    await editButton.waitFor();
    if (process.env.STACKPORT_TEST_MODEL_GLOSSARY_SCREENSHOT) {
      await glossary.screenshot({ path: process.env.STACKPORT_TEST_MODEL_GLOSSARY_SCREENSHOT });
    }
    await editButton.click();
    const update = page.getByRole('dialog', { name: '용어 편집', exact: true });
    await update.getByLabel('표준명', { exact: true }).fill('project_customer_id');
    await update.getByRole('button', { name: '용어 저장', exact: true }).click();
    await update.waitFor({ state: 'hidden' });
    const found = (await invoke('list_model_glossary', { projectId, search: 'project_customer_id', page: 0 })).terms;
    assert.equal(found[0].standard_name, 'project_customer_id');
    assert.equal(found[0].revision, 2);
    await glossary.getByRole('button', { name: '닫기', exact: true }).click();

    await library(page).getByRole('button', { name: /^용어 검사 모델 / }).click();
    const check = editor(page).getByRole('button', { name: '이름 검사', exact: true });
    const report = page.getByRole('dialog', { name: '모델 이름 검사', exact: true });
    await check.click();
    await report.getByText(/표준명은 ‘project_customer_id’입니다/).waitFor();
    assert.equal(await report.getByText(/금지어 ‘old_client’/).count(), 0);
    await report.getByRole('button', { name: '닫기', exact: true }).click();
    await open.click();
    await editButton.click();
    await update.getByRole('button', { name: '용어 삭제', exact: true }).click();
    const confirm = page.getByRole('alertdialog', { name: '용어 삭제', exact: true });
    await confirm.getByRole('button', { name: '취소', exact: true }).click();
    await confirm.waitFor({ state: 'hidden' });
    assert.equal((await invoke('list_model_glossary', { projectId, search: '', page: 0 })).terms.length, 1);
    await update.getByRole('button', { name: '용어 삭제', exact: true }).click();
    await confirm.getByRole('button', { name: '삭제', exact: true }).click();
    await glossary.getByRole('status').getByText('용어를 삭제했습니다.', { exact: true }).waitFor();
    await glossary.getByRole('button', { name: '닫기', exact: true }).click();
    await check.click();
    await report.getByText(/표준명은 ‘customer_id’입니다/).waitFor();
    assert.equal(await report.getByText(/금지어 ‘legacy_customer’/).count(), 0);
  });
}

async function verifySqliteModelCreate(command, page, projectId) {
  const dbPath = path.join(root, 'sqlite-model-create.sqlite');
  const beforePath = path.join(root, 'sqlite-model-before-create.sqlite');
  const db = new DatabaseSync(dbPath);
  const conflictPath = path.join(root, 'sqlite-model-mismatched-parent.sqlite');
  const mismatch = new DatabaseSync(conflictPath);
  try {
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE warehouse(code TEXT NOT NULL PRIMARY KEY); INSERT INTO warehouse VALUES ('main'); CREATE VIEW name_collision AS SELECT code FROM warehouse;");
    mismatch.exec("CREATE TABLE warehouse(code TEXT NOT NULL); INSERT INTO warehouse VALUES ('main');");
    const profile = await command('create_sqlite_profile', { projectId, name: '새 테이블 적용 대상', path: dbPath, environment: 'PROD' });
    const badProfile = await command('create_sqlite_profile', { projectId, name: '외래 키 불일치 대상', path: conflictPath, environment: 'DEV' });
    const field = (name, type, extra = {}) => ({ id: randomUUID(), name, data_type: type, required: false, primary_key: false, ...extra });
    const entity = (name, columns) => ({ id: randomUUID(), name, columns });
    const warehouse = entity('warehouse', [field('code', 'TEXT', { required: true, primary_key: true }), field('notes', 'TEXT')]);
    warehouse.indexes = [{ id: randomUUID(), name: 'ix_warehouse_notes', columns: [{ column: warehouse.columns[1].id, descending: false }] }];
    const parent = entity('batch', [field('sku', 'TEXT', { required: true, primary_key: true, primary_key_position: 2 }),
      field('number', 'INTEGER', { primary_key: true, primary_key_position: 1 }), field('warehouse_code', 'TEXT', { required: true }),
      field('status', 'TEXT', { required: true, default_sql: "'대기'", comment: '처리 상태\n운영 메모' })]);
    const child = entity('batch_item', [field('sku', 'TEXT', { required: true }), field('number', 'INTEGER', { required: true })]);
    const sequence = entity('batch_sequence', [field('id', 'INTEGER', { primary_key: true }), field('label', 'TEXT')]);
    const unselected = entity('optional_batch', [field('id', 'INTEGER')]);
    const collision = entity('name_collision', [field('code', 'TEXT')]);
    const relation = (source, target, columns, name, on_delete) => ({ id: randomUUID(), source: source.id, target: target.id, name,
      cardinality: 'many_to_one', identifying: false, optional: false, on_delete,
      fields: columns.map(([from, to]) => ({ source: source.columns[from].id, target: target.columns[to].id })) });
    const document = { format: 2, name: '신규 배치 물리 모델', kind: 'physical', engine: 'sqlite',
      entities: [warehouse, child, parent, sequence, unselected, collision], relationships: [
        relation(parent, warehouse, [[2, 0]], 'fk_batch_warehouse', 'RESTRICT'),
        relation(child, parent, [[0, 0], [1, 1]], 'fk_batch_item', 'CASCADE'),
      ] };
    await command('create_schema_model', { projectId, document });
    const badBaseline = await command('sqlite_model_baseline', { projectId, profileId: badProfile.id });
    const mismatchPlan = await command('preview_sqlite_model_sync', { baseline: badBaseline.review_token, document,
      changes: [{ operation: 'create_table', entity: parent.id }] });
    const mismatchBackup = path.join(root, 'sqlite-model-before-rejected.sqlite');
    await assert.rejects(command('apply_schema_sync', { token: mismatchPlan.token, destination: mismatchBackup, confirmed: true, production: '' }), /foreign key mismatch.*대상 변경을 되돌렸습니다/s);
    assert.equal(fs.existsSync(mismatchBackup), true);
    assert.equal(mismatch.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'batch'").get().count, 0);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
    await enterModels(page);
    await library(page).getByRole('button', { name: /^신규 배치 물리 모델/ }).click();
    const model = editor(page);
    await model.getByLabel('편집할 엔터티', { exact: true }).selectOption(parent.id);
    const constraints = model.getByRole('region', { name: '테이블 제약 조건', exact: true });
    await constraints.getByRole('button', { name: 'UNIQUE 추가', exact: true }).click();
    const uniqueness = constraints.getByRole('group', { name: 'UNIQUE 제약 1', exact: true });
    await uniqueness.getByLabel('제약 이름').fill('batch_warehouse_sku');
    await uniqueness.getByRole('combobox', { name: /^고유 키 열 1/ }).selectOption(parent.columns[2].id);
    await uniqueness.getByRole('button', { name: '고유 키 열 추가', exact: true }).click();
    assert.equal(await uniqueness.getByRole('combobox', { name: /^고유 키 열 2/ }).inputValue(), parent.columns[0].id);
    assert.equal(await model.getByRole('button', { name: '속성 3 삭제', exact: true }).isDisabled(), true);
    await constraints.getByRole('button', { name: 'CHECK 추가', exact: true }).click();
    const condition = constraints.getByRole('group', { name: 'CHECK 제약 2', exact: true });
    await condition.getByLabel('제약 이름').fill('batch_positive_number');
    await condition.getByLabel('CHECK 조건').fill('number > 0');
    if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
      await constraints.screenshot({ path: path.join(root, 'sqlite-model-constraints-editor.png') });
    }
    await model.getByLabel('편집할 엔터티', { exact: true }).selectOption(sequence.id);
    const idField = model.getByRole('group', { name: '속성 1', exact: true });
    await idField.getByRole('checkbox', { name: '자동 증가', exact: true }).check();
    assert.equal(await idField.getByRole('checkbox', { name: '필수', exact: true }).isChecked(), true);
    assert.equal(await idField.getByLabel('기본값 표현식').count(), 0);
    const indexes = model.getByRole('region', { name: '테이블 인덱스', exact: true });
    await indexes.getByRole('button', { name: '인덱스 추가', exact: true }).click();
    await indexes.getByLabel('인덱스 이름', { exact: true }).fill('ix_sequence_label');
    await indexes.getByRole('button', { name: '인덱스 열 추가', exact: true }).click();
    await indexes.getByRole('button', { name: '인덱스 열 2 위로 이동', exact: true }).click();
    assert.equal(await indexes.getByRole('combobox', { name: /^인덱스 열 1/ }).inputValue(), sequence.columns[1].id);
    await indexes.getByRole('combobox', { name: /^정렬 방향 1/ }).selectOption('desc');
    await indexes.getByRole('checkbox', { name: '부분 인덱스', exact: true }).check();
    await indexes.getByLabel('WHERE 조건', { exact: true }).fill('label IS NOT NULL');
    if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
      await indexes.screenshot({ path: path.join(root, 'sqlite-model-index-editor.png') });
    }
    await model.getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await model.getByText('버전 2 저장 완료', { exact: true }).waitFor();
    await editor(page).getByRole('button', { name: '모델 비교', exact: true }).click();
    const comparison = page.getByRole('dialog', { name: '모델 비교', exact: true });
    const review = page.getByRole('dialog', { name: 'SQLite 모델 변경 적용', exact: true });
    const select = name => comparison.getByRole('button', { name: new RegExp(`^${name} `) }).click();
    const include = name => comparison.getByRole('checkbox', { name: `${name} 테이블 생성에 포함`, exact: true });
    await comparison.getByLabel('비교 기준').selectOption('sqlite');
    await comparison.getByLabel('기준 SQLite 연결').selectOption(profile.id);
    await comparison.getByRole('button', { name: '비교', exact: true }).click();
    await select('name_collision');
    assert.equal(await include('name_collision').count(), 0);
    await select('batch_item');
    await include('batch_item').check();
    const apply = comparison.getByRole('button', { name: 'SQLite 적용 검토', exact: true });
    await apply.click();
    await comparison.getByRole('alert').getByText(/참조하는 batch 테이블을 함께 선택/).waitFor();
    await select('batch');
    await include('batch').check();
    await select('batch_sequence');
    await include('batch_sequence').check();
    await select('warehouse');
    await comparison.getByRole('checkbox', { name: 'warehouse notes 변경 SQL에 포함', exact: true }).check();
    await comparison.getByRole('button', { name: '변경 DDL 미리보기 (4개)', exact: true }).click();
    const sql = await comparison.getByLabel('변경 SQL 원문', { exact: true }).innerText();
    assert.match(sql, /CREATE TABLE "main"\."batch_item"[\s\S]*CREATE TABLE "main"\."batch"[\s\S]*-- 처리 상태[\s\S]*ALTER TABLE "main"\."warehouse" ADD COLUMN "notes"/);
    assert.match(sql, /CONSTRAINT "batch_warehouse_sku" UNIQUE \("warehouse_code", "sku"\)/);
    assert.match(sql, /CONSTRAINT "batch_positive_number" CHECK \(number > 0\)/);
    assert.match(sql, /CREATE TABLE "main"\."batch_sequence"\s*\(\s*"id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT/);
    assert.match(sql, /CREATE INDEX "main"\."ix_sequence_label" ON "batch_sequence" \("label" DESC, "id" ASC\) WHERE label IS NOT NULL/);
    assert.doesNotMatch(sql, /CREATE TABLE[^\n]*(?:optional_batch|warehouse|name_collision)/);
    await apply.click();
    await review.getByText(/테이블 3개 생성 · 열 1개 추가/).waitFor();
    await review.getByLabel('대상 사전 백업 경로').fill(beforePath);
    await review.getByLabel('선택한 대상 백업과 SQL을 검토했습니다.').check();
    const commit = review.getByRole('button', { name: '백업 후 적용', exact: true });
    assert.equal(await commit.isDisabled(), true);
    await review.getByLabel('운영 환경 확인').fill('PROD');
    if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
      await review.screenshot({ path: process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT });
    }
    await commit.click();
    await comparison.getByRole('status').getByText('테이블 4개 변경 적용 및 검증 완료', { exact: true }).waitFor();
    const stored = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'batch'").get().sql;
    assert.match(stored, /-- 처리 상태\s+-- 운영 메모/);
    assert.deepEqual(db.prepare('PRAGMA table_info(batch)').all().map(column => column.pk), [2, 1, 0, 0]);
    assert.equal(db.prepare('SELECT code FROM warehouse').get().code, 'main');
    assert.equal(db.prepare('SELECT notes FROM warehouse').get().notes, null);
    assert.throws(() => db.exec("INSERT INTO batch_item VALUES ('A', 1)"), /FOREIGN KEY/);
    db.exec("INSERT INTO batch(sku, number, warehouse_code) VALUES ('A', 1, 'main'); INSERT INTO batch_item VALUES ('A', 1);");
    assert.equal(db.prepare('SELECT status FROM batch').get().status, '대기');
    assert.throws(() => db.exec("INSERT INTO batch(sku, number, warehouse_code) VALUES ('A', 2, 'main')"), /UNIQUE constraint failed/);
    assert.throws(() => db.exec("INSERT INTO batch(sku, number, warehouse_code) VALUES ('B', 0, 'main')"), /batch_positive_number/);
    db.exec("INSERT INTO batch_sequence(label) VALUES ('first'); DELETE FROM batch_sequence; INSERT INTO batch_sequence(label) VALUES ('second');");
    assert.equal(db.prepare('SELECT id FROM batch_sequence').get().id, 2);
    assert.deepEqual(db.prepare(`SELECT name, "desc" FROM pragma_index_xinfo('ix_sequence_label') WHERE "key" = 1 ORDER BY seqno`).all()
      .map(row => [row.name, row.desc]), [['label', 1], ['id', 0]]);
    assert.equal(db.prepare(`SELECT partial FROM pragma_index_list('batch_sequence') WHERE name='ix_sequence_label'`).get().partial, 1);
    const live = await command('sqlite_model_baseline', { projectId, profileId: profile.id });
    const liveSequence = live.tables.find(table => table.name === 'batch_sequence');
    assert.equal(liveSequence.columns[0].identity, 'by_default');
    assert.equal(liveSequence.indexes[0].where_sql, 'label IS NOT NULL');
    db.exec('DELETE FROM batch');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM batch_item').get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'optional_batch'").get().count, 0);
    const before = new DatabaseSync(beforePath, { readOnly: true });
    try {
      assert.deepEqual(before.prepare('PRAGMA table_info(warehouse)').all().map(column => column.name), ['code']);
      assert.equal(before.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name IN ('batch', 'batch_item', 'batch_sequence')").get().count, 0);
    } finally { before.close(); }

    db.exec('DROP INDEX ix_sequence_label; CREATE INDEX ix_sequence_label ON batch_sequence(label); CREATE INDEX ix_legacy ON batch_sequence(id);');
    await comparison.getByRole('button', { name: '비교', exact: true }).click();
    await select('batch_sequence');
    await comparison.getByRole('checkbox', { name: 'batch_sequence ix_sequence_label 변경 SQL에 포함', exact: true }).check();
    await comparison.getByRole('checkbox', { name: 'batch_sequence ix_legacy 변경 SQL에 포함', exact: true }).check();
    await select('warehouse');
    await comparison.getByRole('checkbox', { name: 'warehouse ix_warehouse_notes 변경 SQL에 포함', exact: true }).check();
    await apply.click();
    await review.getByText('인덱스 1개 추가 · 인덱스 1개 교체 · 인덱스 1개 삭제', { exact: true }).waitFor();
    const reviewedSql = await review.getByLabel('적용할 SQL', { exact: true }).innerText();
    assert.match(reviewedSql, /DROP INDEX "main"\."ix_sequence_label";[\s\S]*CREATE INDEX "main"\."ix_sequence_label"/);
    assert.match(reviewedSql, /DROP INDEX "main"\."ix_legacy"/);
    assert.match(reviewedSql, /CREATE INDEX "main"\."ix_warehouse_notes" ON "warehouse"/);
    const indexBackup = path.join(root, 'sqlite-model-before-index-change.sqlite');
    await review.getByLabel('대상 사전 백업 경로').fill(indexBackup);
    await review.getByLabel('선택한 대상 백업과 SQL을 검토했습니다.').check();
    await review.getByLabel('운영 환경 확인').fill('PROD');
    if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
      await review.screenshot({ path: path.join(root, 'sqlite-model-existing-index-review.png') });
    }
    await commit.click();
    await comparison.getByRole('status').getByText('테이블 2개 변경 적용 및 검증 완료', { exact: true }).waitFor();
    assert.equal(db.prepare("SELECT partial FROM pragma_index_list('batch_sequence') WHERE name='ix_sequence_label'").get().partial, 1);
    assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name='ix_legacy'").get().count, 0);
    assert.equal(db.prepare("SELECT name FROM pragma_index_info('ix_warehouse_notes')").get().name, 'notes');
    assert.equal(db.prepare('SELECT id FROM batch_sequence').get().id, 2);
    assert.equal(await comparison.getByRole('button', { name: /^batch_sequence / }).count(), 0);
  } finally { db.close(); mismatch.close(); }
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const primary = browser.contexts()[0].pages()[0];
  const command = (name, args) => primary.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const errors = [];
  try {
    const { id: projectId } = await command('create_project', { name: '모델 검증 프로젝트' });
    if (process.env.STACKPORT_MODEL_DDL_IMPORT_ONLY === '1') {
      await verifyDdlImport(projectId);
      console.log('Windows PostgreSQL, SQL Server, and Oracle DDL files passed preview, model save, and SQL generation.');
      return;
    }
    if (process.env.STACKPORT_MODEL_CONVERSION_ONLY === '1') {
      await verifyModelConversion(command, projectId);
      console.log('Windows model conversion passed with SQL Server, Oracle and Snowflake previews, review, and reverse conversion.');
      return;
    }
    if (process.env.STACKPORT_SQLITE_MODEL_CREATE_ONLY === '1') {
      primary.on('pageerror', error => errors.push(String(error)));
      await verifySqliteModelCreate(command, primary, projectId);
      assert.deepEqual(errors, []);
      console.log('Windows SQLite model table creation and existing index changes passed (comparison, reviewed DDL, backup and verified catalog).');
      return;
    }
    let id;
    await withSecondDesktopInstance(root, async (invoke, page) => {
      page.on('pageerror', error => errors.push(String(error)));
      await enterModels(page);
      await page.getByRole('button', { name: '새 모델', exact: true }).click();
      const create = page.getByRole('dialog', { name: '새 모델', exact: true });
      await create.getByLabel('모델 이름', { exact: true }).fill('주문 모델');
      await create.getByRole('button', { name: '모델 만들기', exact: true }).click();
      await editor(page).waitFor();
      await addEntity(page, '고객', '고객 번호', true);
      await addEntity(page, '주문', '고객 참조', false);
      await editor(page).getByRole('button', { name: '관계 추가', exact: true }).click();
      await editor(page).getByRole('button', { name: '속성 연결', exact: true }).click();
      await editor(page).getByRole('region', { name: '관계도 캔버스', exact: true }).getByRole('button', { name: '고객', exact: true }).waitFor();
      await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
      await editor(page).getByRole('status').getByText(/버전 2/).waitFor();
      if (process.env.STACKPORT_TEST_SCREENSHOT) {
        await page.getByRole('region', { name: '데이터 모델', exact: true }).screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
      }
      const [entry] = await invoke('list_schema_models', { projectId });
      id = entry.id;
      await entityName(page).fill('보관할 주문');
      const checkpoint = await waitDraft(invoke, projectId, id, '보관할 주문');
      assert.equal(checkpoint.document.entities[1].name, '주문');
      assert.equal(checkpoint.document.relationships[0].fields.length, 1);
    });

    await withSecondDesktopInstance(root, async (invoke, page, pid) => {
      page.on('pageerror', error => errors.push(String(error)));
      await enterModels(page);
      await library(page).getByRole('button', { name: /주문 모델.*초안/ }).click();
      await editor(page).getByRole('status').getByText('보관된 모델 초안을 열었습니다.', { exact: true }).waitFor();
      await editor(page).getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: '보관할 주문' });
      await entityName(page).fill('최신 주문');
      await page.getByRole('button', { name: '데이터베이스', exact: true }).click();
      requestClose(pid);
      await Promise.all([page.waitForEvent('close'), confirm(page).getByRole('button', { name: '초안 보관', exact: true }).click()]);
    });

    await withSecondDesktopInstance(root, async (invoke, page) => {
      page.on('pageerror', error => errors.push(String(error)));
      await waitDraft(invoke, projectId, id, '최신 주문');
      await enterModels(page);
      const open = library(page).getByRole('button', { name: /주문 모델/ });
      await open.click();
      await editor(page).getByRole('button', { name: '모델 닫기', exact: true }).click();
      await confirm(page).getByRole('button', { name: '변경 버리기', exact: true }).click();
      await editor(page).waitFor({ state: 'detached' });
      assert.equal((await invoke('open_schema_model', { projectId, id })).draft, null);
      await open.click();
      await editor(page).getByLabel('버전 이력', { exact: true }).selectOption('1');
      await editor(page).getByRole('button', { name: '선택 버전 편집', exact: true }).click();
      await editor(page).getByText('엔터티를 추가해 관계도를 시작하세요.', { exact: true }).waitFor();
      await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
      await editor(page).getByRole('status').getByText(/버전 3/).waitFor();
      const previous = await invoke('read_schema_model_version', { projectId, id, revision: 2 });
      assert.equal(previous.entities[1].name, '주문');
      assert.equal(previous.relationships[0].fields.length, 1);
    });
    await verifySqliteImport(command, projectId, id);
    await verifyDdlImport(projectId);
    await verifyModelMerge(command, projectId);
    await verifyModelConversion(command, projectId);
    await verifyModelNaming(command, projectId);
    await verifyModelBulkEdit(command, projectId);
    await verifyDiagramExport(command, projectId);
    await verifyModelGlossary(command, projectId);
    await verifySqliteAnalysis(command, projectId);
    await verifyModelLayout(command, projectId);
    await verifyModelArchive(command, projectId);
    assert.deepEqual(errors, []);
    console.log('Windows schema models passed (editable ERD layout, schema analysis, model files, output, bulk editing and SQLite application).');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
