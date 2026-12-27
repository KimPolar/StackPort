const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { chooseDatabase } = require('./database-picker.cjs');
const { withSecondDesktopInstance } = require('./desktop-instance.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const binary = process.env.STACKPORT_MONGO_BIN;
const openssl = process.env.STACKPORT_TEST_OPENSSL || 'openssl';
const python = process.env.STACKPORT_TEST_PYTHON || 'python';
const secret = 'stackport-mongo-catalog-test';
const editSecret = 'stackport-mongo-edit-test';
const indexSecret = 'stackport-mongo-index-test';
const archiveSecret = 'stackport-mongo-archive-test';
const replica = process.env.STACKPORT_MONGO_REPLICA === '1';
const toolsDirectory = process.env.STACKPORT_MONGO_TOOLS_BIN;
const log = path.join(root, 'mongo-server.log');
assert.ok(path.isAbsolute(root) && path.isAbsolute(binary));

function run(file, args) {
  execFileSync(file, args, { cwd: root, windowsHide: true, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
}

async function availablePort() {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

function certificates() {
  const ca = path.join(root, 'mongo-ca.pem');
  const cert = path.join(root, 'mongo-server.pem');
  const key = path.join(root, 'mongo-server.key');
  const combined = path.join(root, 'mongo-identity.pem');
  run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', 'mongo-ca.key', '-out', ca,
    '-subj', '/CN=StackPort MongoDB Test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  run(openssl, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', 'mongo-server.csr', '-subj', '/CN=localhost']);
  const usage = replica ? 'serverAuth,clientAuth' : 'serverAuth';
  fs.writeFileSync(path.join(root, 'mongo-server.ext'), `basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost\nextendedKeyUsage=${usage}\n`);
  run(openssl, ['x509', '-req', '-in', 'mongo-server.csr', '-CA', ca, '-CAkey', 'mongo-ca.key', '-CAcreateserial', '-days', '2',
    '-out', cert, '-extfile', 'mongo-server.ext']);
  fs.writeFileSync(combined, fs.readFileSync(cert, 'utf8') + fs.readFileSync(key, 'utf8'));
  return { ca, combined };
}

async function stop(server) {
  if (!server || server.exitCode !== null || server.signalCode !== null || !server.pid) return;
  const stopped = once(server, 'exit');
  server.kill();
  await stopped;
}

async function verifyMongoPalette(page, workspace) {
  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
  const input = palette.getByRole('combobox', { name: '명령 검색', exact: true });
  const find = palette.getByRole('button', { name: '연결에서 객체 검색', exact: true });
  await input.fill('.*');
  await palette.getByText('MongoDB 검증 · visible · PROD', { exact: true }).waitFor();
  await find.click();
  const empty = palette.getByRole('status').filter({ hasText: /^일치하는 컬렉션이나 뷰가 없습니다\.$/ });
  await empty.waitFor();
  await input.fill('private.data');
  await find.click();
  await empty.waitFor();
  await input.fill('records');
  const view = palette.getByRole('option', { name: /recent_records.*visible.*뷰/ });
  assert.equal(await view.count(), 0);
  await find.press('Enter');
  await view.waitFor();
  await palette.getByRole('option', { name: /edit_records.*visible.*컬렉션/ }).waitFor();
  for (let index = 0; index < 3 && await view.getAttribute('aria-selected') !== 'true'; index++) await input.press('ArrowDown');
  assert.equal(await view.getAttribute('aria-selected'), 'true');
  await input.press('Enter');
  await palette.waitFor({ state: 'detached' });
  const detail = workspace.getByRole('region', { name: 'MongoDB 컬렉션 상세', exact: true });
  await detail.getByRole('heading', { name: 'recent_records', exact: true }).waitFor();
  await detail.locator('pre[aria-label="Canonical Extended JSON"]').first().waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'recent_records');
}

async function verify(page, port, ca, paletteOnly = false) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.setDefaultTimeout(15_000);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: 'MongoDB 실제 서버 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, 'MongoDB');
  const create = page.getByRole('dialog', { name: 'MongoDB 연결 추가', exact: true });
  await create.getByLabel('연결 이름').fill('MongoDB 검증');
  await create.getByLabel('MongoDB 연결 주소').fill(`mongodb://localhost:${port}/visible?authSource=admin&directConnection=true`);
  await create.getByLabel('사용자 이름 (선택)').fill('catalog_reader');
  await create.getByLabel('환경').selectOption('PROD');
  await create.getByLabel('CA 인증서 경로 (선택)').fill(ca);
  await create.getByRole('button', { name: '저장', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  const databaseGroup = explorer.getByRole('button', { name: '데이터베이스 연결 목록', exact: true });
  const entry = explorer.getByRole('button', { name: 'MongoDB MongoDB 검증 열기', exact: true });
  await entry.waitFor();
  assert.equal(await databaseGroup.getAttribute('aria-description'), '연결 1개');
  assert.equal(await explorer.getByRole('button', { name: 'MongoDB', exact: true }).count(), 0);
  await entry.click();
  const workspace = page.getByRole('region', { name: 'MongoDB 작업 공간', exact: true });
  await workspace.getByRole('heading', { name: /MongoDB 검증/ }).waitFor();
  async function connectWorkspace(open = () => workspace.getByRole('button', { name: 'MongoDB 연결', exact: true }).click()) {
    await open();
    const login = page.getByRole('dialog', { name: 'MongoDB 연결', exact: true });
    await login.getByLabel('MongoDB 암호').fill(secret);
    assert.equal(await login.getByRole('button', { name: '연결', exact: true }).isEnabled(), false);
    await login.getByLabel('운영 환경 확인').fill('PROD');
    await login.getByRole('button', { name: '연결', exact: true }).click();
    await login.waitFor({ state: 'detached' });
  }
  if (paletteOnly) {
    const [targetProfile] = await command('list_mongo_profiles', { projectId: project.id });
    await assert.rejects(command('set_workspace_favorite', { projectId: project.id, scope: 'personal', present: true, sessionId: null,
      target: { kind: 'mongodb_object', profile_id: targetProfile.id, schema_name: 'visible', object_name: 'recent_records' } }), /연결한 뒤/);
    const session = await command('open_mongo', { profileId: targetProfile.id, revision: targetProfile.revision, password: secret, confirmation: 'PROD' });
    try {
      const resolve = (database, name, profileId = targetProfile.id) => command('resolve_mongo_catalog_collection', { id: session.id, profileId, database, name });
      await assert.rejects(resolve('visible', 'RECENT_RECORDS'), /찾을 수 없거나/);
      await assert.rejects(resolve('private', 'data'), /권한|찾을 수 없거나/);
      await assert.rejects(resolve('visible', 'recent_records', randomUUID()), /연결을 다시 확인/);
    } finally { await command('close_mongo', { id: session.id }); }
    await connectWorkspace();
    await verifyMongoPalette(page, workspace);
    await require('./network-object-favorite.cjs').verifyNetworkObjectFavorite(page, {
      workspace, object: 'recent_records', qualified: 'visible.recent_records', disconnect: 'MongoDB 연결 끊기',
      loginTitle: 'MongoDB 연결', connect: connectWorkspace,
    });
    assert.deepEqual(errors, []);
    return;
  }

  const [profile] = await command('list_mongo_profiles', { projectId: project.id });
  assert.doesNotMatch(JSON.stringify(profile), new RegExp(secret));
  const alternate = changes => command('create_mongo_profile', { projectId: project.id, input: { ...profile.settings, ...changes } });
  const open = (item, password = secret, confirmation = 'PROD', allowEdits = false, allowIndexes = false, allowNamespaces = false) =>
    command('open_mongo', { profileId: item.id, revision: item.revision, password, confirmation, allowEdits, allowIndexes, allowNamespaces });
  await assert.rejects(open(profile, secret, ''), /PROD/);
  await assert.rejects(open(profile, 'wrong-mongo-password'), /암호|TLS/);
  const badHostname = await alternate({ name: '인증서 호스트 이름 불일치', uri: profile.settings.uri.replace('localhost', '127.0.0.1') });
  await assert.rejects(open(badHostname), /TLS/);

  const session = await open(profile);
  assert.equal(session.database, 'visible');
  const id = session.id;
  try {
    assert.equal(session.allow_edits, false);
    assert.equal(session.allow_namespaces, false);
    await assert.rejects(command('review_mongo_namespace_create', {
      id, database: 'visible', name: 'forbidden', input: { kind: 'collection', validator: '', level: 'strict', action: 'error' },
    }), /컬렉션·뷰 관리를 허용/);
    await assert.rejects(command('review_mongo_index_change', {
      id, database: 'visible', collection: 'records', input: { kind: 'drop', name: 'expiry' },
    }), /인덱스 관리를 허용/);
    await assert.rejects(command('begin_mongo_document_edit', {
      id, database: 'visible', collection: 'edit_records', change: { kind: 'insert' },
    }), /편집을 허용한/);
    assert.deepEqual((await command('mongo_databases', { id, search: '', page: 0 })).items, ['visible']);
    assert.deepEqual((await command('mongo_databases', { id, search: '.*', page: 0 })).items, []);
    const database = 'visible';
    const collections = (await command('mongo_collections', { id, database, search: 'records', page: 0 })).items;
    assert.deepEqual(collections.map(item => [item.name, item.kind]).sort(), [['edit_records', 'collection'], ['recent_records', 'view'], ['records', 'collection']]);
    const viewOptions = JSON.parse(await command('mongo_namespace_definition', { id, database, collection: 'recent_records' }));
    assert.equal(viewOptions.viewOn, 'records');
    assert.deepEqual(viewOptions.pipeline, [{ $match: { rank: { $gte: { $numberInt: '20' } } } }]);
    await assert.rejects(command('mongo_namespace_definition', { id, database, collection: 'missing' }), /찾을 수 없습니다/);
    await assert.rejects(command('mongo_namespace_definition', { id, database: 'private', collection: 'data' }), /권한/);
    const query = { filter: '', projection: '', sort_field: '_id', descending: false, page: 0 };
    const list = (changes = {}, target = database) => command('mongo_documents', { id, database: target, collection: 'records', query: { ...query, ...changes } });
    const first = await list();
    assert.equal(first.items.length, 20);
    assert.equal(first.has_next, true);
    assert.deepEqual(JSON.parse(first.items[0].json), {
      _id: { $oid: '000000000000000000000001' }, rank: { $numberInt: '0' }, title: '문서 0',
      exact: { $numberLong: '9223372036854775807' }, decimal: { $numberDecimal: '123.4500' },
      payload: { $binary: { base64: 'AP8=', subType: '00' } },
    });
    const last = await list({ page: 1 });
    assert.equal(last.items.length, 3);
    assert.equal(last.has_next, false);
    assert.equal(last.items[2].json, null);
    await verifyMongoExportCommands(command, id);
    const filtered = await list({ filter: '{"rank":{"$gte":20}}', projection: '{"rank":1,"_id":0}', sort_field: 'rank', descending: true });
    assert.deepEqual(filtered.items.map(item => JSON.parse(item.json).rank.$numberInt), ['22', '21', '20']);
    const count = (filter, target = database, collection = 'records') =>
      command('count_mongo_documents', { id, database: target, collection, filter });
    assert.equal(await count(''), '23');
    assert.equal(await count('{"rank":{"$gte":20}}'), '3');
    assert.equal(await count('{"rank":{"$gte":21}}', database, 'recent_records'), '2');
    assert.equal(await count('{"rank":{"$gt":22}}'), '0');
    await assert.rejects(count('{"$where":"return true"}'), /필터/);
    await assert.rejects(count('', 'private', 'data'), /권한/);
    await assert.rejects(list({ filter: '{"$where":"return true"}' }), /필터/);
    await assert.rejects(list({}, 'private'), /권한/);
    const indexes = await command('mongo_indexes', { id, database, collection: 'records' });
    assert.equal(indexes.items.find(index => index.name === 'expiry').ttl_seconds, 600);
    assert.deepEqual(JSON.parse(indexes.items.find(index => index.name === 'rank_desc').keys), { rank: { $numberInt: '-1' } });
    const analyze = (sampleSize, db = database, collection = 'schema_samples') =>
      command('mongo_schema_sample', { id, database: db, collection, sampleSize });
    const schema = await analyze(100);
    assert.equal(schema.documents, 3);
    assert.equal(schema.oversized, 1);
    assert.equal(schema.structure_limited, false);
    const field = (...path) => schema.fields.find(item => JSON.stringify(item.path) === JSON.stringify(path.map(name =>
      name === null ? { kind: 'array_item' } : { kind: 'field', name })));
    assert.deepEqual(field('events').types, { Array: 3 });
    assert.equal(field('events', null, 'value').documents, 2);
    assert.deepEqual(field('events', null, 'value').types, { Int32: 1, String: 2 });
    assert.deepEqual(field('optional').types, { Int64: 1, Null: 1 });
    assert.deepEqual(field('name.with.dot').types, { Boolean: 1 });
    assert.deepEqual(field('name', 'with', 'dot').types, { String: 1 });
    assert.doesNotMatch(JSON.stringify(schema), /mixed-value|nested-value/u);
    const single = await analyze(1);
    assert.equal(single.documents + single.oversized, 1);
    await assert.rejects(analyze(0), /표본 크기/);
    await assert.rejects(analyze(101), /표본 크기/);
    await assert.rejects(analyze(20, 'private', 'data'), /권한/);
    const viewSchema = await analyze(50, database, 'recent_records');
    assert.equal(viewSchema.documents, 2);
    assert.equal(viewSchema.oversized, 1);
    const stage = (operator, expression, enabled = true) => ({ operator, expression, enabled });
    const preview = (stages, through = null, db = database, collection = 'records') =>
      command('mongo_pipeline_preview', { id, database: db, collection, request: { stages, through } });
    const pipeline = [
      stage('$match', '{"rank":{"$gte":20},"exact":{"$numberLong":"9223372036854775807"}}'),
      stage('$project', '{"rank":1,"exact":1,"_id":0}'),
      stage('$limit', '{아직 작성 중', false),
      stage('$group', '{"_id":null,"total":{"$sum":"$rank"},"exact":{"$max":"$exact"}}'),
    ];
    assert.equal((await preview(pipeline, 2)).items.length, 3);
    assert.deepEqual(JSON.parse((await preview(pipeline)).items[0].json), {
      _id: null, total: { $numberInt: '63' }, exact: { $numberLong: '9223372036854775807' },
    });
    const capped = await preview([stage('$match', '{}')]);
    assert.equal(capped.items.length, 20);
    assert.equal(capped.has_next, true);
    const groupedView = await preview([stage('$count', '"count"')], null, database, 'recent_records');
    assert.equal(JSON.parse(groupedView.items[0].json).count.$numberInt, '3');
    const facet = await preview([stage('$facet', '{"totals":[{"$count":"count"}]}')]);
    assert.equal(JSON.parse(facet.items[0].json).totals[0].count.$numberInt, '23');
    await assert.rejects(preview([stage('$group', '{'), stage('$limit', '1')]), /1단계.*Extended JSON/);
    await assert.rejects(preview([stage('$out', '"changed"')]), /1단계/);
    await assert.rejects(preview([stage('$facet', '{"unsafe":[{"$lookup":{"from":"records","as":"joined","pipeline":[{"$merge":"changed"}]}}]}')]), /읽기 전용/);
    await assert.rejects(preview([stage('$project', '{"calc":{"$function":{"body":"function() { return 1; }","args":[],"lang":"js"}}}')]), /JavaScript/);
    await assert.rejects(preview([stage('$count', '"count"')], null, 'private', 'data'), /권한/);
  } finally {
    await command('close_mongo', { id });
  }
  await assert.rejects(command('mongo_databases', { id, search: '', page: 0 }), /닫혔습니다/);

  await connectWorkspace();
  await verifyMongoPalette(page, workspace);
  await workspace.getByRole('button', { name: 'records 컬렉션', exact: true }).click();
  const detail = workspace.getByRole('region', { name: 'MongoDB 컬렉션 상세' });
  await detail.locator('pre[aria-label="Canonical Extended JSON"]').filter({ hasText: '문서 0' }).waitFor();
  await detail.getByText('필터 및 정렬', { exact: true }).click();
  await detail.getByLabel('필터 JSON').fill('{"rank":{"$gte":20}}');
  await detail.getByLabel('표시 필드 JSON').fill('{"rank":1,"_id":0}');
  await detail.getByLabel('정렬 필드').fill('rank');
  await detail.getByLabel('정렬 방향').selectOption('desc');
  await detail.getByRole('button', { name: '조회 적용' }).click();
  await detail.locator('pre[aria-label="Canonical Extended JSON"]').filter({ hasText: '"22"' }).waitFor();
  await verifyMongoExportEditor(page, detail);
  await verifyFindBuilder(page, detail);
  await detail.getByRole('button', { name: '인덱스', exact: true }).click();
  await detail.getByRole('rowheader', { name: 'expiry', exact: true }).waitFor();
  await verifyPipeline(page, detail);
  await workspace.getByRole('button', { name: 'schema_samples 컬렉션', exact: true }).click();
  await detail.getByRole('button', { name: '스키마 분석', exact: true }).click();
  await detail.getByLabel('표본 크기', { exact: true }).selectOption('100');
  await detail.getByRole('button', { name: '표본 분석', exact: true }).click();
  await detail.getByText(/분석 문서 3개.*혼합 유형 2개/u).waitFor();
  await detail.getByText(/64 KiB를 넘은 문서 1개/u).waitFor();
  const schemaTable = detail.getByRole('table', { name: 'MongoDB 문서 스키마', exact: true });
  await schemaTable.getByRole('rowheader', { name: '["name.with.dot"]', exact: true }).waitFor();
  await schemaTable.getByRole('rowheader', { name: 'name.with.dot', exact: true }).waitFor();
  await detail.getByRole('checkbox', { name: '혼합 유형만', exact: true }).check();
  assert.deepEqual(await schemaTable.getByRole('rowheader').allTextContents(), ['events[].value', 'optional']);
  const searchField = detail.getByRole('searchbox', { name: '필드 경로 검색', exact: true });
  await searchField.fill('events');
  assert.deepEqual(await schemaTable.getByRole('rowheader').allTextContents(), ['events[].value']);
  assert.match(await schemaTable.innerText(), /66\.7%.*Int32.*1개.*String.*2개/su);
  await workspace.getByRole('button', { name: 'recent_records 뷰', exact: true }).click();
  await detail.getByRole('heading', { name: 'recent_records' }).waitFor();
  await detail.locator('pre[aria-label="Canonical Extended JSON"]').filter({ hasText: '문서 20' }).waitFor();
  await detail.getByRole('button', { name: '스키마 분석', exact: true }).click();
  assert.equal(await detail.getByRole('table', { name: 'MongoDB 문서 스키마', exact: true }).count(), 0);
  await workspace.getByRole('button', { name: 'MongoDB 연결 끊기', exact: true }).click();
  await detail.waitFor({ state: 'detached' });

  const editProfile = await alternate({ name: '편집 검증', username: 'document_editor' });
  const indexProfile = await alternate({ name: '인덱스 검증', username: 'index_editor' });
  const archiveProfile = toolsDirectory ? await alternate({ name: '아카이브 검증', username: 'archive_restorer',
    uri: profile.settings.uri.replace('/visible?', '/?') }) : null;
  await verifyDocumentCommands(command, open, profile, editProfile, port, ca);
  await verifyIndexCommands(command, () => open(indexProfile, indexSecret, 'PROD', false, true));
  const fixtureAction = (...action) => run(python, [path.join(__dirname, 'mongo-fixture.py'), String(port), ca, ...action]);
  await verifyMongoImportCommands(command, open, profile, editProfile, fixtureAction);
  if (toolsDirectory) await verifyMongoArchiveCommands(command, open, profile, indexProfile, fixtureAction);
  await verifyNamespaceCommands(command, () => open(indexProfile, indexSecret, 'PROD', true, false, true),
    fixtureAction);
  await verifyCollectionDropCommands(command, () => open(indexProfile, indexSecret, 'PROD', false, false, true), fixtureAction);
  await verifyCollectionRenameCommands(command, () => open(indexProfile, indexSecret, 'PROD', false, false, true), fixtureAction);
  const limitedNamespace = await open(profile, secret, 'PROD', false, false, true);
  try {
    const denied = await command('review_mongo_namespace_create', { id: limitedNamespace.id, database: 'visible',
      name: 'denied_collection', input: { kind: 'collection', validator: '', level: 'strict', action: 'error' } });
    await assert.rejects(command('apply_mongo_namespace_create', { id: limitedNamespace.id, token: denied.token, confirmation: 'PROD' }), /생성할 권한/);
    const validation = await command('review_mongo_namespace_validation', { id: limitedNamespace.id, database: 'visible', name: 'records',
      input: { validator: '{"rank":{"$gte":0}}', level: 'strict', action: 'error' } });
    await assert.rejects(command('apply_mongo_namespace_validation', { id: limitedNamespace.id, token: validation.token, confirmation: 'PROD' }), /변경할 권한/);
    const view = await command('review_mongo_namespace_view', { id: limitedNamespace.id, database: 'visible', name: 'recent_records',
      input: { source: 'records', pipeline: '[{"$match":{"rank":21}}]' } });
    await assert.rejects(command('apply_mongo_namespace_view', { id: limitedNamespace.id, token: view.token, confirmation: 'PROD' }), /뷰를 변경할 권한/);
    const drop = await command('review_mongo_collection_drop', { id: limitedNamespace.id, database: 'visible', name: 'records' });
    await assert.rejects(command('apply_mongo_collection_drop', { id: limitedNamespace.id, token: drop.token, confirmation: 'PROD', approval: 'DROP' }), /삭제할 권한/);
    const rename = await command('review_mongo_collection_rename', {
      id: limitedNamespace.id, database: 'visible', name: 'records', newName: 'denied_rename',
    });
    await assert.rejects(command('apply_mongo_collection_rename', {
      id: limitedNamespace.id, token: rename.token, confirmation: 'PROD',
    }), /이름을 변경할 권한/);
  } finally {
    await command('close_mongo', { id: limitedNamespace.id });
  }
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await explorer.getByRole('button', { name: 'MongoDB 편집 검증 열기', exact: true }).click();
  await verifyDocumentEditor(page, workspace, detail);
  await detail.waitFor({ state: 'detached' });
  await explorer.getByRole('button', { name: 'MongoDB 인덱스 검증 열기', exact: true }).click();
  await workspace.getByRole('button', { name: 'MongoDB 연결', exact: true }).click();
  const indexLogin = page.getByRole('dialog', { name: 'MongoDB 연결', exact: true });
  await indexLogin.getByLabel('MongoDB 암호').fill(indexSecret);
  await indexLogin.getByLabel('운영 환경 확인').fill('PROD');
  await indexLogin.getByRole('checkbox', { name: '이 연결에서 인덱스 관리 허용', exact: true }).check();
  await indexLogin.getByRole('checkbox', { name: '이 연결에서 컬렉션·뷰 관리 허용', exact: true }).check();
  await indexLogin.getByRole('button', { name: '연결', exact: true }).click();
  await indexLogin.waitFor({ state: 'detached' });
  if (toolsDirectory) await verifyMongoArchiveEditor(page, workspace, detail);
  await verifyIndexEditor(page, workspace, detail);
  await verifyNamespaceEditor(page, workspace, detail);
  await verifyCollectionRenameEditor(page, workspace, detail);
  await verifyCollectionDropEditor(page, workspace, detail, 'ui_renamed');
  if (archiveProfile) {
    const archive = await verifyMongoDatabaseArchive(command, () => open(archiveProfile, archiveSecret, 'PROD', false, false, true), fixtureAction);
    await explorer.getByRole('button', { name: 'MongoDB 아카이브 검증 열기', exact: true }).click();
    await verifyMongoDatabaseArchiveEditor(page, workspace, archive);
  }
  const audit = [];
  let cursor = null;
  do {
    const { events, next_cursor: next } = await command('list_audit_events', { before: cursor });
    audit.push(...events);
    cursor = next;
  } while (cursor !== null);
  const edits = audit.filter(event => event.operation.startsWith('mongo.document.'));
  const imports = audit.filter(event => event.operation === 'mongo.import.json');
  assert.ok(imports.some(event => event.outcome === 'succeeded' && event.affected_count === 23 && event.object_name === 'visible.transfer_target'));
  assert.ok(imports.some(event => event.outcome === 'failed' && event.affected_count === (replica ? 0 : 100)));
  assert.ok(imports.every(event => event.policy === 'mongo-document-import-uuid-prod-reviewed'));
  assert.doesNotMatch(JSON.stringify(imports), /mongo-all\.json|9223372036854775807|roundtrip-private-input\.json/u);
  assert.ok(audit.some(event => event.operation === 'mongo.import.csv' && event.object_name === 'visible.transfer_csv'
    && event.affected_count === 1 && event.outcome === 'succeeded' && event.policy === 'mongo-document-import-uuid-prod-reviewed'));
  if (toolsDirectory) {
    const archiveEvents = audit.filter(event => event.operation.startsWith('mongo.archive.'));
    assert.ok(archiveEvents.some(event => event.operation === 'mongo.archive.backup' && event.outcome === 'succeeded'
      && event.object_name === 'visible.records' && event.policy === 'mongo-native-archive-no-overwrite'));
    assert.ok(archiveEvents.some(event => event.operation === 'mongo.archive.restore' && event.outcome === 'succeeded'
      && event.object_name === 'visible.archive_recovered' && event.affected_count === 23
      && event.policy === 'mongo-archive-new-collection-prod-reviewed'));
    assert.ok(archiveEvents.some(event => event.operation === 'mongo.archive.restore.database' && event.outcome === 'succeeded'
      && /^restore_full_[a-f0-9]{32}$/.test(event.object_name) && event.affected_count === 2
      && event.policy === 'mongo-archive-new-database-prod-reviewed'));
    assert.doesNotMatch(JSON.stringify(archiveEvents), /mongo-roundtrip|archive\.gz|stackport-mongo-(?:index|archive)-test/u);
  }
  for (const kind of ['insert', 'duplicate', 'replace', 'delete']) {
    assert.ok(edits.some(event => event.operation === `mongo.document.${kind}` && event.outcome === 'succeeded'));
  }
  assert.ok(edits.some(event => event.operation === 'mongo.document.delete' && event.outcome === 'failed'));
  assert.doesNotMatch(JSON.stringify(edits), /9223372036854775807|write-fixture|편집한 문서/u);
  assert.ok(audit.some(event => event.operation === 'mongo.index.create' && event.outcome === 'succeeded'));
  assert.ok(audit.some(event => event.operation === 'mongo.index.drop' && event.outcome === 'succeeded'));
  assert.ok(audit.some(event => event.operation === 'mongo.index.modify' && event.outcome === 'succeeded'));
  assert.ok(audit.some(event => event.operation === 'mongo.index.modify' && event.outcome === 'failed'));
  for (const operation of ['mongo.namespace.create_collection', 'mongo.namespace.create_view', 'mongo.namespace.validation', 'mongo.namespace.update_view']) {
    assert.ok(audit.some(event => event.operation === operation && event.outcome === 'succeeded'));
  }
  assert.ok(audit.some(event => event.operation === 'mongo.namespace.drop_collection' && event.outcome === 'succeeded'
    && event.object_name === 'namespace_new.drop_target' && event.policy === 'mongo-collection-drop-uuid-prod-reviewed'));
  assert.ok(audit.some(event => event.operation === 'mongo.namespace.rename_collection' && event.outcome === 'succeeded'
    && event.object_name === 'namespace_new.rename_source → namespace_new.rename_destination'
    && event.policy === 'mongo-collection-rename-uuid-prod-reviewed'));
  for (const format of ['json', 'csv']) {
    assert.ok(audit.some(event => event.operation === 'mongo.export.' + format && event.outcome === 'succeeded'
      && event.policy === 'mongo-readonly-file-no-overwrite' && event.object_name?.startsWith('visible.')));
  }
  assert.deepEqual(errors, []);
}

async function verifyMongoExportCommands(command, id) {
  const database = 'visible';
  const runExport = async ({ name, collection = 'records', query = {}, format = 'json', fields = [], token }) => {
    const destination = path.join(root, name);
    const request = token ?? await command('prepare_query', {});
    return command('export_mongo_documents', { id, token: request, database, collection, input: {
      query, options: { destination, format, include_header: true, spreadsheet_safe: true }, fields,
    } });
  };
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const full = await runExport({ name: 'mongo-all.json', query: { sort_field: 'rank', descending: true, page: 4 } });
  assert.equal(full.status, 'exported');
  assert.equal(full.report.rows, 23);
  const docs = JSON.parse(read('mongo-all.json'));
  assert.equal(docs[0].rank.$numberInt, '22');
  assert.equal(docs[0].large.length, 70000);
  assert.equal(docs[0].exact.$numberLong, '9223372036854775807');
  assert.equal(docs[0].decimal.$numberDecimal, '123.4500');
  assert.deepEqual(docs[0].payload.$binary, { base64: 'AP8=', subType: '00' });
  assert.equal(docs[0]._id.$oid, '000000000000000000000017');
  assert.equal(docs.at(-1).rank.$numberInt, '0');
  assert.equal(full.report.size_bytes, Buffer.byteLength(read('mongo-all.json')));
  const saved = read('mongo-all.json');
  await assert.rejects(runExport({ name: 'mongo-all.json' }), /이미 있습니다/);
  assert.equal(read('mongo-all.json'), saved);
  const batches = await runExport({ name: 'mongo-batches.json', collection: 'export_batches' });
  assert.equal(batches.report.rows, 130);
  assert.deepEqual(JSON.parse(read('mongo-batches.json')).map(doc => Number(doc._id.$numberInt)),
    Array.from({ length: 130 }, (_, index) => index));

  const projected = await runExport({ name: 'mongo-view.json', collection: 'recent_records', query: {
    filter: '{"rank":{"$gte":21}}', projection: '{"rank":1,"_id":0}', sort_field: 'rank', descending: true,
  } });
  assert.equal(projected.report.rows, 2);
  assert.deepEqual(JSON.parse(read('mongo-view.json')), [{ rank: { $numberInt: '22' } }, { rank: { $numberInt: '21' } }]);
  await runExport({ name: 'mongo-empty.json', query: { filter: '{"rank":-10}' } });
  assert.deepEqual(JSON.parse(read('mongo-empty.json')), []);
  await assert.rejects(runExport({ name: 'mongo-ambiguous.json', collection: 'export_ambiguous' }), /손실 없이/);
  assert.ok(!fs.existsSync(path.join(root, 'mongo-ambiguous.json')));

  const csv = await runExport({ name: 'mongo-columns.csv', collection: 'export_special', format: 'csv',
    fields: ['formula', 'array.0.n', 'meta.label', 'missing'] });
  assert.equal(csv.report.rows, 1);
  assert.equal(csv.report.protected_fields, 1);
  assert.equal(read('mongo-columns.csv'),
    '"formula","array.0.n","meta.label","missing"\r\n"\'=1+1",-9007199254740993,"쉼표, ""인용""\n다음 줄",\\N\r\n');
  await assert.rejects(runExport({ name: 'mongo-invalid.csv', format: 'csv', fields: ['rank', 'rank'] }), /중복 없이/);
  assert.ok(!fs.existsSync(path.join(root, 'mongo-invalid.csv')));

  const token = await command('prepare_query', {});
  assert.equal(await command('cancel_query', { token }), true);
  assert.deepEqual(await runExport({ name: 'mongo-cancelled.json', token }), { status: 'cancelled' });
  assert.ok(!fs.existsSync(path.join(root, 'mongo-cancelled.json')));
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith('.stackport-json-') || name.startsWith('.stackport-csv-')));
}

async function verifyMongoExportEditor(page, detail) {
  const open = detail.getByRole('button', { name: '문서 내보내기', exact: true });
  const dialog = page.getByRole('dialog', { name: '결과 내보내기', exact: true });
  await open.click();
  await dialog.getByText(/Canonical Extended JSON 배열/).waitFor();
  const json = path.join(root, 'mongo-ui.json');
  await dialog.getByLabel('새 JSON 파일 경로').fill(json);
  await dialog.getByRole('button', { name: 'JSON 저장', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(JSON.parse(fs.readFileSync(json, 'utf8')), ['22', '21', '20'].map(rank => ({ rank: { $numberInt: rank } })));
  await detail.getByText(/JSON 저장 완료 · 3행/u).waitFor();

  await open.click();
  await dialog.getByLabel('파일 형식').selectOption('CSV');
  await dialog.getByText(/BSON 타입 정보가 일부 손실됩니다/).waitFor();
  assert.equal(await dialog.getByLabel('CSV 필드 경로').inputValue(), 'rank');
  const csv = path.join(root, 'mongo-ui.csv');
  await dialog.getByLabel('새 CSV 파일 경로').fill(csv);
  await dialog.getByRole('button', { name: 'CSV 저장', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(fs.readFileSync(csv, 'utf8'), '"rank"\r\n22\r\n21\r\n20\r\n');
  await detail.getByText(/CSV 저장 완료 · 3행/u).waitFor();
}

async function verifyMongoImportCommands(command, open, reader, writer, fixtureAction) {
  const database = 'visible';
  const primary = await open(writer, editSecret, 'PROD', true);
  const readonly = await open(reader, secret, 'PROD', true);
  const disabled = await open(writer, editSecret);
  const id = primary.id;
  const review = (file, collection = 'transfer_target', session = id) =>
    command('review_mongo_document_import', { id: session, database, collection, path: file });
  const apply = (token, confirmation = 'PROD', acceptPartial = !replica, session = id) =>
    command('apply_mongo_document_import', { id: session, token, confirmation, acceptPartial });
  const count = (filter = '', collection = 'transfer_target') =>
    command('count_mongo_documents', { id, database, collection, filter });
  const write = (name, text) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, text);
    return file;
  };
  try {
    const source = path.join(root, 'mongo-all.json');
    await assert.rejects(review(source, 'transfer_target', disabled.id), /편집을 허용한/);
    await assert.rejects(review(source, 'recent_records'), /일반 MongoDB 컬렉션/);
    await assert.rejects(review(write('import-duplicate-fields.json', '[{"nested":{"same":1,"same":2}}]')), /중복 필드/);
    const inspected = await review(source);
    assert.equal(inspected.atomic, replica);
    assert.equal(inspected.document_count, 23);
    assert.equal(inspected.sample.length, 3);
    assert.equal(inspected.sample[0].truncated, true);
    assert.equal(await count(), '1');
    await assert.rejects(apply(inspected.token, ''), /PROD/);
    if (!replica) await assert.rejects(apply(inspected.token, 'PROD', false), /유지됨을 확인/);
    assert.deepEqual(await apply(inspected.token), {
      status: 'complete', document_count: 23, inserted: 23, stopped_at: null, reason: null, audit_warning: false,
    });
    await assert.rejects(apply(inspected.token), /검토가 만료됐거나 변경/);
    assert.equal(await count(), '24');

    const destination = path.join(root, 'roundtrip-private-output.json');
    const token = await command('prepare_query');
    const exported = await command('export_mongo_documents', { id, token, database, collection: 'transfer_target', input: {
      query: { sort_field: 'rank', descending: true, filter: '{"rank":{"$gte":0}}' },
      options: { destination, format: 'json', include_header: true, spreadsheet_safe: true },
    } });
    assert.equal(exported.report.rows, 23);
    assert.deepEqual(fs.readFileSync(destination), fs.readFileSync(source));

    const mutable = write('roundtrip-private-input.json', '{"_id":"first"}');
    const inspectedMutable = await review(mutable);
    fs.writeFileSync(mutable, '{"_id":"different"}');
    await assert.rejects(apply(inspectedMutable.token), /파일이 변경/);
    assert.equal(await count(), '24');
    const discarded = await review(mutable);
    await command('discard_mongo_document_import', { id, token: discarded.token });
    await assert.rejects(apply(discarded.token), /검토가 만료됐거나 변경/);

    const insufficient = await review(mutable, 'transfer_target', readonly.id);
    const denied = await apply(insufficient.token, 'PROD', !replica, readonly.id);
    assert.equal(denied.status, 'stopped');
    assert.equal(denied.inserted, 0);
    assert.match(denied.reason, /쓰기 권한/);
    const replaced = await review(mutable, 'transfer_replaced');
    fixtureAction('recreate_import_collection');
    const stale = await apply(replaced.token);
    assert.equal(stale.status, 'stopped');
    assert.equal(stale.inserted, 0);
    assert.match(stale.reason, /컬렉션이 변경/);
    assert.equal(await count('{"_id":"replacement"}', 'transfer_replaced'), '1');
    assert.equal(await count('', 'transfer_replaced'), '1');

    const invalid = await review(write('import-validation.json', '[{"qty":1},{"qty":-1},{"qty":2}]'), 'transfer_validated');
    const invalidResult = await apply(invalid.token);
    assert.equal(invalidResult.status, 'stopped');
    assert.equal(invalidResult.inserted, replica ? 0 : 1);
    assert.equal(invalidResult.stopped_at, 2);
    assert.match(invalidResult.reason, /유효성 검사/);
    assert.equal(await count('', 'transfer_validated'), replica ? '0' : '1');

    const lines = [...Array.from({ length: 100 }, (_, index) => ({ _id: `batch-${index}`, marker: 'bulk' })),
      { _id: 'taken', marker: 'bulk' }, { _id: 'not-attempted', marker: 'bulk' }].map(value => JSON.stringify(value)).join('\n');
    const grouped = await review(write('import-batch.jsonl', lines));
    assert.equal(grouped.document_count, 102);
    const stopped = await apply(grouped.token);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.stopped_at, 101);
    assert.equal(stopped.inserted, replica ? 0 : 100);
    assert.match(stopped.reason, /고유 인덱스/);
    assert.equal(await count('{"marker":"bulk"}'), replica ? '0' : '100');
    assert.equal(await count('{"_id":"taken","marker":"original"}'), '1');
    assert.equal(await count('{"_id":"not-attempted"}'), '0');
    await verifyMongoCsvCommands(command, id, database);
  } finally {
    for (const session of [primary, readonly, disabled]) await command('close_mongo', { id: session.id });
  }
}

async function verifyMongoCsvCommands(command, id, database) {
  const collection = 'transfer_csv';
  const file = path.join(root, 'mongo-columns.csv');
  const inspect = (path, header) => command('inspect_mongo_import_csv', { id, path, header });
  const review = (path, source) => command('review_mongo_document_import', { id, database, collection, path, source });
  const apply = token => command('apply_mongo_document_import', { id, token, confirmation: 'PROD', acceptPartial: false });
  const read = async filter => {
    const page = await command('mongo_documents', { id, database, collection, query: { filter } });
    return JSON.parse(page.items[0].json);
  };
  const headers = await inspect(file, true);
  assert.deepEqual(headers.columns, ['formula', 'array.0.n', 'meta.label', 'missing']);
  const fields = [
    { name: 'formula', kind: 'text' }, { name: 'exact.n', kind: 'int64' },
    { name: 'label', kind: 'text' }, { name: 'missing', kind: 'text' },
  ];
  const csvSource = { format: 'csv', header: true, digest: headers.digest, fields };
  await assert.rejects(review(file, { ...csvSource, fields: fields.map(field => ({ ...field, name: 'duplicate' })) }), /고유 필드/);
  await assert.rejects(review(file, { ...csvSource, fields: fields.map((field, index) => index === 1 ? { ...field, kind: 'int32' } : field) }), /문서 1: 2열/);
  const checked = await review(file, csvSource);
  assert.equal(checked.document_count, 1);
  assert.equal(checked.atomic, replica);
  const first = JSON.parse(checked.sample[0].json);
  assert.deepEqual(first['exact.n'], { $numberLong: '-9007199254740993' });
  assert.equal(first.missing, null);
  assert.equal((await apply(checked.token)).inserted, 1);
  assert.deepEqual(await read('{"formula":"\'=1+1"}'), first);
  assert.equal(first.label, '쉼표, "인용"\n다음 줄');

  const noHeader = path.join(root, 'mongo-csv-types.csv');
  fs.writeFileSync(noHeader, 'typed,123.4500,true,2025-01-02T03:04:05Z,"{""$oid"":""000000000000000000000001""}","\\N",discard');
  const columns = await inspect(noHeader, false);
  assert.deepEqual(columns.columns, Array.from({ length: 7 }, (_, index) => `column_${index + 1}`));
  const typedSource = { format: 'csv', header: false, digest: columns.digest, fields: [
    { name: '_id', kind: 'text' }, { name: 'precise', kind: 'decimal128' }, { name: 'active', kind: 'boolean' },
    { name: 'created', kind: 'date_time' }, { name: 'object', kind: 'extended_json' },
    { name: 'literal', kind: 'text' }, { name: '', kind: 'skip' },
  ] };
  const typed = await review(noHeader, typedSource);
  const sample = JSON.parse(typed.sample[0].json);
  assert.equal(sample._id, 'typed');
  assert.deepEqual(sample.precise, { $numberDecimal: '123.4500' });
  assert.equal(sample.active, true);
  assert.deepEqual(sample.created, { $date: { $numberLong: '1735787045000' } });
  assert.deepEqual(sample.object, { $oid: '000000000000000000000001' });
  assert.equal(sample.literal, '\\N');
  assert.equal(Object.keys(sample).length, 6);
  fs.appendFileSync(noHeader, '\r\n');
  await assert.rejects(review(noHeader, typedSource), /CSV 파일이 변경/);
}

async function verifyMongoArchiveCommands(command, open, reader, administrator, fixtureAction) {
  const database = 'visible';
  const backupConnection = await open(reader);
  const restoredConnection = await open(administrator, indexSecret, 'PROD', false, false, true);
  const id = restoredConnection.id;
  const source = path.join(root, 'mongo-roundtrip.archive.gz');
  const all = path.join(root, 'mongo-database.archive.gz');
  const request = () => command('prepare_query');
  async function backup(destination, overrides = {}, token) {
    return command('create_mongo_backup', { id: backupConnection.id, request: token ?? await request(), input: {
      database, collection: 'records', directory: toolsDirectory, destination, password: secret, confirmation: 'PROD', ...overrides,
    } });
  }
  async function preview(collection, file = source, connection = id) {
    return command('preview_mongo_restore', { id: connection, request: await request(), input: {
      database, collection, directory: toolsDirectory, source: file,
    } });
  }
  async function apply(review, confirmation = 'PROD', name = 'records') {
    return command('apply_mongo_restore', { id, request: await request(), token: review.token, sourceDatabase: database,
      sourceCollection: name, password: indexSecret, confirmation,
    });
  }
  const listed = async search => (await command('mongo_collections', { id, database, search, page: 0 })).items.map(item => item.name);
  try {
    await assert.rejects(backup(source, { confirmation: '' }), /PROD/);
    await assert.rejects(backup(source, { database: 'admin' }), /일반 MongoDB 데이터베이스/);
    const stopped = await request();
    assert.equal(await command('cancel_query', { token: stopped }), true);
    await assert.rejects(backup(source, {}, stopped), /중단되었습니다/);
    assert.equal(fs.existsSync(source), false);
    await assert.rejects(backup(source, { password: 'incorrect-archive-fixture-password' }), /mongodump.*실패/);
    assert.equal(fs.existsSync(source), false);

    const dumped = await backup(source);
    assert.equal(dumped.namespaces.length, 1);
    assert.equal(dumped.namespaces[0].database, 'visible');
    assert.equal(dumped.namespaces[0].collection, 'records');
    assert.equal(dumped.namespaces[0].documents, 23);
    assert.equal(dumped.namespaces[0].restore_supported, true);
    assert.match(dumped.server_version, /^8\.0\./);
    assert.match(dumped.tool_version, /^100\./);
    const bytes = fs.readFileSync(source);
    assert.equal(bytes.length, dumped.size_bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), dumped.sha256);
    await assert.rejects(backup(source), /같은 이름의 파일/);
    assert.deepEqual(fs.readFileSync(source), bytes);
    const databaseDump = await backup(all, { collection: null });
    assert.ok(databaseDump.namespaces.some(item => item.collection === 'recent_records' && item.kind === 'view' && !item.restore_supported));
    assert.ok(databaseDump.namespaces.some(item => item.collection === 'records' && item.documents === 23));

    const corrupt = path.join(root, 'mongo-incomplete.archive.gz');
    fs.writeFileSync(corrupt, bytes.subarray(0, -4));
    await assert.rejects(preview('incomplete_archive', corrupt), /형식 또는 무결성/);
    await assert.rejects(preview('records'), /이미 있습니다/);
    await assert.rejects(preview('archive_denied', source, backupConnection.id), /컬렉션·뷰 관리를 허용/);
    await assert.rejects(command('preview_mongo_restore', { id, request: await request(), input: {
      database: 'restore_no_access', collection: null, directory: toolsDirectory, source: all,
    } }), /권한/);
    const changedSource = path.join(root, 'mongo-changing.archive.gz');
    fs.copyFileSync(source, changedSource);
    const changed = await preview('archive_source_changed', changedSource);
    fs.copyFileSync(all, changedSource);
    await assert.rejects(apply(changed), /검토 이후.*변경/);
    assert.deepEqual(await listed('archive_source_changed'), []);

    const race = await preview('archive_race');
    fixtureAction('occupy_restore_destination');
    await assert.rejects(apply(race), /이미 있습니다/);
    const conflict = await command('mongo_documents', { id, database, collection: 'archive_race', query: {} });
    assert.equal(JSON.parse(conflict.items[0].json)._id, 'other-client');
    const review = await preview('archive_recovered', all);
    assert.equal(review.sha256, databaseDump.sha256);
    assert.match(review.target_version, /^8\.0\./);
    assert.equal(review.restore_tool_version, dumped.tool_version);
    assert.deepEqual(await listed('archive_recovered'), []);
    await assert.rejects(apply(review, ''), /PROD/);
    await assert.rejects(apply(review, 'PROD', 'recent_records'), /일반 MongoDB 컬렉션/);
    const restored = await apply(review);
    assert.deepEqual(restored, { database, collection: 'archive_recovered', documents: 23, sha256: databaseDump.sha256, audit_warning: false });
    await assert.rejects(apply(review), /검토가 만료됐거나 변경/);
    assert.deepEqual(await listed('stackport_restore_'), []);
    const exportFile = path.join(root, 'mongo-archive-recovered.json');
    const outcome = await command('export_mongo_documents', { id, token: await request(), database, collection: restored.collection,
      input: { query: { sort_field: 'rank', descending: true }, options: { destination: exportFile, format: 'json', include_header: true, spreadsheet_safe: true } },
    });
    assert.equal(outcome.report.rows, 23);
    assert.deepEqual(fs.readFileSync(exportFile), fs.readFileSync(path.join(root, 'mongo-all.json')));
    const indexes = name => readSortedIndexes(command, { id, database, collection: name });
    assert.deepEqual(await indexes(restored.collection), await indexes('records'));
  } finally {
    for (const connection of [backupConnection, restoredConnection]) await command('close_mongo', { id: connection.id });
  }
}

async function readSortedIndexes(command, target) {
  const indexes = await command('mongo_indexes', target);
  return { ...indexes, items: indexes.items.toSorted((left, right) => left.name.localeCompare(right.name)) };
}

async function verifyMongoDatabaseArchive(command, open, fixtureAction) {
  const { id, database: selected } = await open();
  assert.equal(selected, null);
  const database = 'archive_data';
  const source = path.join(root, 'mongo-whole-db.archive.gz');
  const request = () => command('prepare_query');
  const preview = async prefix => command('preview_mongo_restore', { id, request: await request(), input: {
    source, directory: toolsDirectory, database: prefix, collection: null,
  } });
  const apply = async (review, confirmation = 'PROD', sourceCollection = null) => command('apply_mongo_restore', {
    id, request: await request(), token: review.token, sourceDatabase: database, sourceCollection, password: archiveSecret, confirmation,
  });
  const documents = (db, collection) => command('mongo_documents', { id, database: db, collection, query: { sort_field: '_id' } });
  const indexes = db => readSortedIndexes(command, { id, database: db, collection: 'readings' });
  const definitions = (db, collection) => command('mongo_namespace_definition', { id, database: db, collection });
  try {
    const dump = await command('create_mongo_backup', { id, request: await request(), input: {
      database, collection: null, directory: toolsDirectory, destination: source, password: archiveSecret, confirmation: 'PROD',
    } });
    const telemetry = dump.namespaces.find(item => item.collection === 'telemetry');
    assert.equal(telemetry.kind, 'timeseries');
    assert.ok(telemetry.documents > 0);
    assert.equal(dump.namespaces.find(item => item.collection === 'empty_telemetry').documents, 0);
    assert.equal(dump.namespaces.find(item => item.collection === 'selected_projection').view_on, 'selected_readings');
    await assert.rejects(preview('invalid*prefix'), /데이터베이스의 이름 앞부분/);
    const race = await preview('restore_race');
    fixtureAction('occupy_restore_database', race.target_database);
    await assert.rejects(apply(race), /이미 컬렉션이나 뷰가 있습니다/);
    assert.deepEqual((await documents(race.target_database, 'readings')).items.map(item => JSON.parse(item.json)._id), ['other-client']);

    const review = await preview('restore_full');
    const expected = { name: database, collections: 4, views: 2, documents: 2, buckets: telemetry.documents };
    assert.deepEqual(review.database_sources, [expected]);
    assert.match(review.target_database, /^restore_full_[a-f0-9]{32}$/);
    assert.equal(review.sha256, dump.sha256);
    const listed = await command('mongo_databases', { id, search: review.target_database, page: 0 });
    assert.deepEqual(listed.items, []);
    await assert.rejects(apply(review, ''), /PROD/);
    await assert.rejects(apply(review, 'PROD', 'readings'), /검토한 원본 MongoDB 데이터베이스/);
    const restored = await apply(review);
    assert.deepEqual(restored, { database: review.target_database, documents: 2, sha256: dump.sha256,
      audit_warning: false, restored_database: expected });
    await assert.rejects(apply(review), /검토가 만료됐거나 변경/);
    for (const collection of ['readings', 'empty', 'selected_readings', 'selected_projection', 'telemetry', 'empty_telemetry']) {
      assert.deepEqual(await documents(restored.database, collection), await documents(database, collection));
      assert.deepEqual(JSON.parse(await definitions(restored.database, collection)), JSON.parse(await definitions(database, collection)));
    }
    assert.deepEqual(await indexes(restored.database), await indexes(database));
    assert.deepEqual((await command('mongo_databases', { id, search: restored.database, page: 0 })).items, [restored.database]);
    return source;
  } finally {
    await command('close_mongo', { id });
  }
}

async function verifyMongoDatabaseArchiveEditor(page, workspace, archive) {
  await workspace.getByRole('button', { name: 'MongoDB 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'MongoDB 연결', exact: true });
  await login.getByLabel('MongoDB 암호').fill(archiveSecret);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('checkbox', { name: '이 연결에서 컬렉션·뷰 관리 허용', exact: true }).check();
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: '복원', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'MongoDB 복원', exact: true });
  await dialog.getByLabel('MongoDB Database Tools 폴더').fill(toolsDirectory);
  await dialog.getByLabel('복원 아카이브 경로').fill(archive);
  await dialog.getByLabel('새 데이터베이스 이름 앞부분').fill('복구_in_ui');
  await dialog.getByRole('button', { name: '아카이브 검토', exact: true }).click();
  await dialog.getByRole('heading', { name: '복원 아카이브 검토' }).waitFor();
  const revealed = (await dialog.locator('.confirm-copy').innerText()).match(/복구_in_ui_[a-f0-9]{32}/u)?.[0];
  assert.ok(revealed);
  await dialog.getByText('복원할 객체', { exact: true }).click();
  await dialog.getByText('selected_projection · 뷰 원본 selected_readings', { exact: true }).waitFor();
  await dialog.getByLabel('MongoDB 암호').fill(archiveSecret);
  await dialog.getByLabel('운영 환경 확인').fill('PROD');
  await dialog.getByRole('button', { name: '검토한 데이터베이스 복원', exact: true }).click();
  await workspace.getByText('MongoDB 복원 완료', { exact: true }).waitFor();
  await workspace.getByRole('button', { name: revealed, exact: true }).waitFor();
  await workspace.getByRole('button', { name: 'selected_projection 뷰', exact: true }).click();
  await workspace.locator('pre[aria-label="Canonical Extended JSON"]').filter({ hasText: '9223372036854775807' }).waitFor();
}

async function verifyMongoArchiveEditor(page, workspace, detail, useStored = false) {
  const action = workspace.getByRole('button', { name: '백업·복원', exact: true });
  const dialog = page.getByRole('dialog', { name: 'MongoDB 백업·복원', exact: true });
  const accept = () => dialog.getByLabel('운영 환경 확인').fill('PROD');
  const enterPassword = async () => {
    if (useStored) {
      await dialog.getByRole('checkbox', { name: '저장한 암호 사용', exact: true }).check();
      assert.equal(await dialog.getByLabel('MongoDB 암호', { exact: true }).count(), 0);
    } else await dialog.getByLabel('MongoDB 암호').fill(indexSecret);
  };
  const file = path.join(root, 'mongo-ui.archive.gz');
  await workspace.getByRole('button', { name: 'records 컬렉션', exact: true }).click();
  await action.click();
  assert.equal(await dialog.getByLabel('백업 범위').inputValue(), 'collection');
  await dialog.getByLabel('MongoDB Database Tools 폴더').fill(toolsDirectory);
  await dialog.getByLabel('새 백업 파일 경로').fill(file);
  await enterPassword();
  await accept();
  await dialog.getByRole('button', { name: '백업 만들기', exact: true }).click();
  await workspace.getByText('MongoDB 백업 완료', { exact: true }).waitFor();
  assert.equal(fs.existsSync(file), true);
  await action.click();
  await dialog.getByLabel('작업').selectOption('restore');
  await dialog.getByLabel('MongoDB Database Tools 폴더').fill(toolsDirectory);
  await dialog.getByLabel('복원 아카이브 경로').fill(file);
  await dialog.getByLabel('새 컬렉션 이름').fill('ui_archive_recovered');
  await dialog.getByRole('button', { name: '아카이브 검토', exact: true }).click();
  await dialog.getByRole('heading', { name: '복원 아카이브 검토' }).waitFor();
  assert.match(await dialog.getByLabel('복원할 원본 컬렉션').innerText(), /visible\.records.*23개/);
  const restoreButton = dialog.getByRole('button', { name: '검토한 컬렉션 복원' });
  assert.equal(await restoreButton.isDisabled(), true);
  await enterPassword();
  await accept();
  await restoreButton.click();
  await workspace.getByText('MongoDB 복원 완료', { exact: true }).waitFor();
  await detail.getByRole('heading', { name: 'ui_archive_recovered', exact: true }).waitFor();
}

async function verifyCollectionDropCommands(command, openAdmin, changeFixture) {
  const first = await openAdmin();
  const second = await openAdmin();
  const database = 'namespace_new';
  const name = 'drop_target';
  const review = (id, target = name) => command('review_mongo_collection_drop', { id, database, name: target });
  const apply = (id, token, approval = 'DROP', confirmation = 'PROD') =>
    command('apply_mongo_collection_drop', { id, token, approval, confirmation });
  const catalog = async () => (await command('mongo_collections', { id: first.id, database, search: '', page: 0 })).items;
  const rows = async collection => (await command('mongo_documents', { id: first.id, database, collection, query: {} }))
    .items.map(item => JSON.parse(item.json)._id);
  try {
    changeFixture('create_drop_target');
    const initial = await review(first.id);
    assert.equal(initial.estimated_documents, '2');
    assert.equal(initial.index_count, 2);
    assert.deepEqual(initial.dependent_views, ['on_drop_direct', 'on_drop_indirect', 'on_drop_lookup']);
    assert.deepEqual(await rows(name), ['first', 'second']);
    await assert.rejects(review(second.id, 'on_drop_direct'), /일반 MongoDB 컬렉션/);
    await assert.rejects(apply(second.id, initial.token), /만료되었거나/);
    await assert.rejects(apply(first.id, initial.token, 'DROP', ''), /PROD/);
    await assert.rejects(apply(first.id, initial.token, ''), /DROP/);
    changeFixture('add_drop_dependency');
    await assert.rejects(apply(first.id, initial.token), /의존 뷰가 바뀌었습니다/);
    const original = await review(first.id);
    assert.ok(original.dependent_views.includes('on_drop_new'));
    changeFixture('recreate_drop_target');
    await assert.rejects(apply(first.id, original.token), /컬렉션 또는 의존 뷰가 바뀌었습니다/);
    assert.deepEqual(await rows(name), ['replacement']);
    const final = await review(first.id);
    assert.equal(final.estimated_documents, '1');
    assert.equal((await apply(first.id, final.token)).kind, 'collection');
    await assert.rejects(apply(first.id, final.token), /만료되었거나/);
    assert.ok(!(await catalog()).some(item => item.name === name));
    assert.ok((await catalog()).some(item => item.name === 'on_drop_indirect' && item.kind === 'view'));
    assert.deepEqual(await rows('drop_origin'), ['keep']);
  } finally {
    await Promise.all([first, second].map(session => command('close_mongo', { id: session.id })));
  }
}

async function verifyCollectionDropEditor(page, workspace, detail, name) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  const entry = button(workspace, name + ' 컬렉션');
  await entry.click();
  await button(detail, '정의').click();
  await button(detail, '컬렉션 삭제').click();
  const dialog = page.getByRole('dialog', { name: 'MongoDB 컬렉션 삭제', exact: true });
  await button(dialog, '삭제 영향 조회').click();
  await dialog.getByText('문서 약 0개', { exact: true }).waitFor();
  await dialog.getByText('인덱스 1개', { exact: true }).waitFor();
  await dialog.getByText('이 데이터베이스에 이 컬렉션을 사용하는 뷰가 없습니다.', { exact: true }).waitFor();
  const apply = button(dialog, '검토한 컬렉션 삭제');
  assert.equal(await apply.isDisabled(), true);
  await dialog.getByLabel('컬렉션 삭제 승인').fill('DROP');
  assert.equal(await apply.isDisabled(), true);
  await dialog.getByLabel('운영 환경 확인').fill('PROD');
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  await entry.waitFor({ state: 'detached' });
  await detail.waitFor({ state: 'detached' });
  await workspace.getByText('visible.' + name + ' 컬렉션 삭제 완료.', { exact: true }).waitFor();
  await button(workspace, 'records 컬렉션').waitFor();
  assert.equal(await entry.count(), 0);
}

async function verifyCollectionRenameCommands(command, openAdmin, changeFixture) {
  const first = await openAdmin();
  const second = await openAdmin();
  const database = 'namespace_new';
  const name = 'rename_source';
  const destination = 'rename_destination';
  const review = (id, newName, source = name) =>
    command('review_mongo_collection_rename', { id, database, name: source, newName });
  const apply = (id, token, confirmation = 'PROD') =>
    command('apply_mongo_collection_rename', { id, token, confirmation });
  const rows = async collection => (await command('mongo_documents', { id: first.id, database, collection, query: {} }))
    .items.map(item => JSON.parse(item.json)._id);
  try {
    changeFixture('create_rename_source');
    await assert.rejects(review(first.id, name), /기존 이름과 다른/);
    await assert.rejects(review(first.id, 'system.views'), /유효한 MongoDB 컬렉션 이름/);
    await assert.rejects(review(first.id, 'rename_taken'), /이미 있습니다/);
    await assert.rejects(review(first.id, 'uses_rename_source'), /이미 있습니다/);
    await assert.rejects(review(first.id, destination, 'uses_rename_source'), /일반 MongoDB 컬렉션/);
    const initial = await review(first.id, destination);
    assert.deepEqual(initial.dependent_views, ['uses_rename_source']);
    assert.deepEqual(initial.destination_views, ['uses_rename_destination']);
    assert.deepEqual(await rows(name), ['original']);
    await assert.rejects(apply(second.id, initial.token), /만료되었거나/);
    await assert.rejects(apply(first.id, initial.token, ''), /PROD/);
    changeFixture('occupy_rename_destination');
    await assert.rejects(apply(first.id, initial.token), /이미 있습니다/);
    assert.deepEqual(await rows(destination), ['late-target']);
    assert.deepEqual(await rows(name), ['original']);
    changeFixture('clear_rename_destination');
    const reviewedViews = await review(first.id, destination);
    changeFixture('add_rename_dependency');
    await assert.rejects(apply(first.id, reviewedViews.token), /의존 뷰가 바뀌었습니다/);
    const outdated = await review(first.id, destination);
    assert.deepEqual(outdated.destination_views, ['uses_rename_destination', 'uses_rename_destination_late']);
    changeFixture('recreate_rename_source');
    await assert.rejects(apply(first.id, outdated.token), /컬렉션 또는 의존 뷰가 바뀌었습니다/);
    const latest = await review(first.id, destination);
    assert.deepEqual(await apply(first.id, latest.token), { database, name: destination, kind: 'collection', audit_warning: false });
    await assert.rejects(apply(first.id, latest.token), /만료되었거나/);
    assert.deepEqual(await rows(destination), ['replacement']);
    assert.deepEqual(await rows('uses_rename_destination'), ['replacement']);
    assert.deepEqual(await rows('rename_taken'), ['keep-target']);
    const indexes = await command('mongo_indexes', { id: first.id, database, collection: destination });
    assert.ok(indexes.items.some(index => index.name === 'qty_idx'));
    const catalog = await command('mongo_collections', { id: first.id, database, search: '', page: 0 });
    assert.ok(!catalog.items.some(item => item.name === name));
    assert.ok(catalog.items.some(item => item.name === 'uses_rename_source' && item.kind === 'view'));
  } finally {
    await Promise.all([first, second].map(session => command('close_mongo', { id: session.id })));
  }
}

async function verifyCollectionRenameEditor(page, workspace, detail) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  const original = button(workspace, 'ui_collection 컬렉션');
  await original.click();
  await button(detail, '정의').click();
  await button(detail, '컬렉션 이름 변경').click();
  const dialog = page.getByRole('dialog', { name: 'MongoDB 컬렉션 이름 변경', exact: true });
  await dialog.getByLabel('새 컬렉션 이름').fill('ui_renamed');
  await button(dialog, '이름 변경 검토').click();
  await dialog.getByText(/visible\.ui_collection → visible\.ui_renamed/u).waitFor();
  const apply = button(dialog, '검토한 이름 적용');
  assert.equal(await apply.isDisabled(), true);
  await dialog.getByLabel('운영 환경 확인').fill('PROD');
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  await detail.getByRole('heading', { name: 'ui_renamed', exact: true }).waitFor();
  await button(workspace, 'ui_renamed 컬렉션').waitFor();
  assert.equal(await original.count(), 0);
}

async function verifyNamespaceCommands(command, openAdmin, changeFixture) {
  const first = await openAdmin();
  const second = await openAdmin();
  const database = 'namespace_new';
  const collection = 'validated_items';
  const available = async id => (await command('mongo_databases', { id, search: database, page: 0 })).items;
  const review = (id, name, input) => command('review_mongo_namespace_create', { id, database, name, input });
  const apply = (id, token, confirmation = 'PROD') => command('apply_mongo_namespace_create', { id, token, confirmation });
  const definition = { kind: 'collection', validator: '{"$jsonSchema":{"required":["qty"],"properties":{"qty":{"bsonType":"int"}}}}',
    level: 'strict', action: 'error' };
  const settings = id => command('mongo_namespace_validation_settings', { id, database, name: collection });
  const reviewValidation = (id, validator, name = collection) => command('review_mongo_namespace_validation', {
    id, database, name, input: { validator, level: 'strict', action: 'error' },
  });
  const applyValidation = (id, token, confirmation = 'PROD') => command('apply_mongo_namespace_validation', { id, token, confirmation });
  const viewName = 'filtered_items';
  const viewSettings = id => command('mongo_namespace_view_settings', { id, database, name: viewName });
  const reviewView = (id, source, pipeline, name = viewName) =>
    command('review_mongo_namespace_view', { id, database, name, input: { source, pipeline } });
  const applyView = (id, token, confirmation = 'PROD') => command('apply_mongo_namespace_view', { id, token, confirmation });
  const queryView = async id => (await command('mongo_documents', { id, database, collection: viewName, query: {} }))
    .items.map(item => JSON.parse(item.json)._id);
  const insert = async (id, input) => {
    const draft = await command('begin_mongo_document_edit', { id, database, collection, change: { kind: 'insert' } });
    const prepared = await command('review_mongo_document_edit', { id, token: draft.token, input });
    return command('apply_mongo_document_edit', { id, token: prepared.token, confirmation: 'PROD', approval: '' });
  };
  try {
    assert.equal(first.allow_namespaces, true);
    assert.equal(first.allow_indexes, false);
    assert.deepEqual(await available(first.id), []);
    await assert.rejects(review(first.id, 'invalid', { kind: 'view', source: 'missing', pipeline: '[]' }), /원본 이름/);
    const before = await review(first.id, collection, definition);
    const competitor = await review(second.id, collection, definition);
    assert.match(before.definition, /\$jsonSchema/);
    assert.deepEqual(await available(first.id), []);
    await assert.rejects(apply(second.id, before.token), /만료되었거나/);
    await assert.rejects(apply(first.id, before.token, ''), /PROD/);
    assert.deepEqual(await apply(first.id, before.token), { database, name: collection, kind: 'collection', audit_warning: false });
    assert.deepEqual(await available(first.id), [database]);
    await assert.rejects(apply(first.id, before.token), /만료되었거나/);
    await assert.rejects(apply(second.id, competitor.token), /이미 있습니다/);
    await assert.rejects(insert(first.id, '{"_id":"invalid","qty":"3"}'), /유효성 검사/);
    await insert(first.id, '{"_id":"keep","qty":{"$numberInt":"4"}}');
    await insert(first.id, '{"_id":"reject-by-view","qty":{"$numberInt":"1"}}');
    const view = { kind: 'view', source: collection, pipeline: '[{"$match":{"qty":{"$gte":3}}}]' };
    const preview = await review(first.id, viewName, view);
    assert.match(preview.definition, /"viewOn": "validated_items"/);
    assert.equal((await apply(first.id, preview.token)).kind, 'view');
    assert.deepEqual(await queryView(first.id), ['keep']);
    const initialView = await viewSettings(first.id);
    assert.equal(initialView.source, collection);
    assert.match(initialView.pipeline, /\$numberInt/);
    await assert.rejects(reviewView(first.id, initialView.source, initialView.pipeline), /변경할 MongoDB 뷰/);
    await assert.rejects(reviewView(first.id, viewName, '[]', collection), /수정할 MongoDB 뷰/);
    await assert.rejects(reviewView(first.id, viewName, '[]'), /원본 이름/);
    await assert.rejects(reviewView(first.id, collection, '[{"$lookup":{"pipeline":[{"$merge":"elsewhere"}]}}]'), /읽기 전용/);
    const source = await review(first.id, 'alternate_source', { kind: 'view', source: collection, pipeline: '[]' });
    await apply(first.id, source.token);
    const staleView = await reviewView(second.id, collection, '[]');
    const nextView = await reviewView(first.id, 'alternate_source', '[{"$redact":"$$KEEP"},{"$match":{"qty":{"$lt":3}}}]');
    assert.match(nextView.previous_definition, /"viewOn": "validated_items"/);
    assert.match(nextView.definition, /"viewOn": "alternate_source"/);
    await assert.rejects(applyValidation(first.id, nextView.token), /만료되었거나/);
    await assert.rejects(applyView(first.id, nextView.token, ''), /PROD/);
    assert.equal((await applyView(first.id, nextView.token)).kind, 'view');
    await assert.rejects(applyView(second.id, staleView.token), /뷰 정의가 바뀌었습니다/);
    assert.deepEqual(await queryView(first.id), ['reject-by-view']);
    const dependent = await review(first.id, 'dependent_view', { kind: 'view', source: viewName, pipeline: '[]' });
    await apply(first.id, dependent.token);
    const cycle = await reviewView(first.id, 'dependent_view', '[]');
    await assert.rejects(applyView(first.id, cycle.token), /자신을 참조/);
    assert.deepEqual(await queryView(first.id), ['reject-by-view']);
    changeFixture('create_view_source');
    const missingSource = await reviewView(first.id, 'temporary_view_source', '[]');
    changeFixture('drop_view_source');
    await assert.rejects(applyView(first.id, missingSource.token), /원본 이름/);
    assert.deepEqual(await queryView(first.id), ['reject-by-view']);
    assert.deepEqual(JSON.parse((await settings(first.id)).validator), JSON.parse(definition.validator));
    await assert.rejects(reviewValidation(first.id, definition.validator), /변경할 유효성/);
    await assert.rejects(reviewValidation(first.id, definition.validator, 'filtered_items'), /일반 MongoDB 컬렉션/);
    const rule = await reviewValidation(first.id, '{"qty":{"$gte":{"$numberInt":"3"}}}');
    const competingRule = await reviewValidation(second.id, '{"qty":{"$gte":{"$numberInt":"3"}}}');
    assert.match(rule.previous_definition, /\$jsonSchema/);
    assert.match(rule.definition, /\$gte/);
    await assert.rejects(apply(first.id, rule.token), /만료되었거나/);
    await assert.rejects(applyValidation(first.id, rule.token, ''), /PROD/);
    const writes = await Promise.allSettled([applyValidation(first.id, rule.token), applyValidation(second.id, competingRule.token)]);
    assert.equal(writes.filter(write => write.status === 'fulfilled').length, 1);
    assert.match(String(writes.find(write => write.status === 'rejected').reason), /규칙이 바뀌었습니다/);
    await assert.rejects(insert(first.id, '{"_id":"too-low","qty":{"$numberInt":"1"}}'), /유효성 검사/);
    await insert(first.id, '{"_id":"new-rule","qty":{"$numberInt":"5"}}');
    const currentRule = await settings(first.id);
    const warning = await command('review_mongo_namespace_validation', { id: first.id, database, name: collection,
      input: { ...currentRule, action: 'warn' } });
    await applyValidation(first.id, warning.token);
    assert.deepEqual(await settings(first.id), { ...currentRule, action: 'warn' });
    await insert(first.id, '{"_id":"warn-only","qty":{"$numberInt":"1"}}');
    const removal = await reviewValidation(first.id, '');
    assert.deepEqual(JSON.parse(removal.definition).validator, {});
    await applyValidation(first.id, removal.token);
    assert.equal((await settings(first.id)).validator, '');
    await insert(first.id, '{"_id":"no-rule"}');

    const originalCollection = await reviewValidation(first.id, definition.validator);
    changeFixture('recreate_validation_collection');
    await assert.rejects(applyValidation(first.id, originalCollection.token), /컬렉션.*바뀌었습니다/);
    assert.equal((await settings(second.id)).validator, '');
  } finally {
    await Promise.all([first, second].map(session => command('close_mongo', { id: session.id })));
  }
}

async function verifyNamespaceEditor(page, workspace, detail) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  await button(workspace, '컬렉션·뷰 만들기').click();
  const dialog = page.getByRole('dialog', { name: 'MongoDB 컬렉션·뷰 만들기', exact: true });
  await dialog.getByLabel('컬렉션 이름', { exact: true }).fill('ui_collection');
  await dialog.getByLabel('유효성 규칙 (선택, Extended JSON)').fill('{"$jsonSchema":{"required":["title"]}}');
  await button(dialog, '생성 검토').click();
  await dialog.getByLabel('생성 명령', { exact: true }).filter({ hasText: '$jsonSchema' }).waitFor();
  const apply = button(dialog, '생성 적용');
  assert.equal(await apply.isDisabled(), true);
  await dialog.getByLabel('운영 환경 확인').fill('PROD');
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  await detail.getByRole('heading', { name: 'ui_collection', exact: true }).waitFor();
  await button(workspace, 'ui_collection 컬렉션').waitFor();
  await button(detail, '정의').click();
  await detail.getByLabel('컬렉션 정의', { exact: true }).filter({ hasText: '$jsonSchema' }).waitFor();
  await button(detail, '유효성 규칙 편집').click();
  const validating = page.getByRole('dialog', { name: 'MongoDB 유효성 규칙 편집', exact: true });
  const rule = validating.getByLabel('유효성 규칙 (선택, Extended JSON)');
  assert.match(await rule.inputValue(), /"title"/);
  await rule.fill('{"$jsonSchema":{"required":["code"]}}');
  await button(validating, '변경 검토').click();
  await validating.getByLabel('변경 전 유효성 설정', { exact: true }).filter({ hasText: 'title' }).waitFor();
  await validating.getByLabel('변경 후 유효성 설정', { exact: true }).filter({ hasText: 'code' }).waitFor();
  assert.equal(await button(validating, '변경 적용').isDisabled(), true);
  await validating.getByLabel('운영 환경 확인').fill('PROD');
  await button(validating, '변경 적용').click();
  await validating.waitFor({ state: 'detached' });
  await detail.getByLabel('컬렉션 정의', { exact: true }).filter({ hasText: 'code' }).waitFor();
  await button(detail, '유효성 규칙 편집').click();
  await rule.fill('');
  await button(validating, '변경 검토').click();
  await validating.getByText('유효성 규칙이 제거됩니다.', { exact: true }).waitFor();
  await validating.getByLabel('운영 환경 확인').fill('PROD');
  await button(validating, '변경 적용').click();
  await validating.waitFor({ state: 'detached' });
  const settingsWithoutRule = await detail.getByLabel('컬렉션 정의', { exact: true }).textContent();
  assert.deepEqual(JSON.parse(settingsWithoutRule).validator ?? {}, {});

  await button(workspace, '컬렉션·뷰 만들기').click();
  await dialog.getByLabel('생성 유형', { exact: true }).selectOption('view');
  await dialog.getByLabel('뷰 이름', { exact: true }).fill('ui_view');
  await dialog.getByLabel('원본 컬렉션 또는 뷰 이름', { exact: true }).fill('records');
  await dialog.getByLabel('뷰 파이프라인 (Extended JSON 배열)').fill('[{"$match":{"rank":21}}]');
  await button(dialog, '생성 검토').click();
  await dialog.getByLabel('생성 명령', { exact: true }).filter({ hasText: '$match' }).waitFor();
  await dialog.getByLabel('운영 환경 확인').fill('PROD');
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  await detail.getByRole('heading', { name: 'ui_view', exact: true }).waitFor();
  await button(workspace, 'ui_view 뷰').waitFor();
  await detail.getByLabel('Canonical Extended JSON').filter({ hasText: '문서 21' }).waitFor();
  assert.equal(await detail.locator('.mongo-document-list summary').count(), 1);
  await button(detail, '정의').click();
  await detail.getByLabel('뷰 정의', { exact: true }).filter({ hasText: 'viewOn' }).waitFor();
  await button(detail, '뷰 정의 편집').click();
  const viewEdit = page.getByRole('dialog', { name: 'MongoDB 뷰 정의 편집', exact: true });
  const originalSource = viewEdit.getByLabel('원본 컬렉션 또는 뷰 이름', { exact: true });
  const viewPipeline = viewEdit.getByLabel('뷰 파이프라인 (Extended JSON 배열)');
  assert.equal(await originalSource.inputValue(), 'records');
  assert.match(await viewPipeline.inputValue(), /"21"/);
  await originalSource.fill('recent_records');
  await viewPipeline.fill('[{"$match":{"rank":20}}]');
  await button(viewEdit, '변경 검토').click();
  await viewEdit.getByLabel('변경 전 뷰 정의', { exact: true }).filter({ hasText: '"records"' }).waitFor();
  await viewEdit.getByLabel('변경 후 뷰 정의', { exact: true }).filter({ hasText: '"recent_records"' }).waitFor();
  assert.equal(await button(viewEdit, '변경 적용').isDisabled(), true);
  await viewEdit.getByLabel('운영 환경 확인').fill('PROD');
  await button(viewEdit, '변경 적용').click();
  await viewEdit.waitFor({ state: 'detached' });
  await detail.getByLabel('뷰 정의', { exact: true }).filter({ hasText: 'recent_records' }).waitFor();
  await button(detail, '문서').click();
  await detail.getByLabel('Canonical Extended JSON').filter({ hasText: '문서 20' }).waitFor();
  assert.equal(await detail.locator('.mongo-document-list summary').count(), 1);
}

async function verifyIndexCommands(command, openAdmin) {
  const primary = await openAdmin();
  assert.equal(primary.allow_indexes, true);
  assert.equal(primary.allow_edits, false);
  const other = await openAdmin();
  const scope = { database: 'visible', collection: 'records' };
  const review = (id, input) => command('review_mongo_index_change', { id, ...scope, input });
  const get = async name => (await command('mongo_indexes', { id: primary.id, ...scope })).items.find(index => index.name === name);
  const apply = (id, token, approval = '', confirmation = 'PROD') => command('apply_mongo_index_change', { id, token, approval, confirmation });
  const create = (name, keys, options = {}) => ({ kind: 'create', name, keys, unique: false, expire_after_seconds: null, ...options });
  const drop = name => ({ kind: 'drop', name });
  const modify = (name, hidden, expire_after_seconds) => ({ kind: 'modify', name, hidden, expire_after_seconds });
  try {
    await assert.rejects(review(primary.id, drop('*')), /이름/);
    await assert.rejects(review(primary.id, drop('_id_')), /이름/);
    await assert.rejects(command('review_mongo_index_change', {
      id: primary.id, ...scope, collection: 'recent_records', input: drop('expiry'),
    }), /일반 MongoDB 컬렉션/);
    for (const [draft, check] of [
      [create('compound_review', [{ field: 'title', kind: 'desc' }, { field: 'rank', kind: 'asc' }], { unique: true }),
        index => { assert.deepEqual(Object.keys(JSON.parse(index.keys)), ['title', 'rank']); assert.equal(index.unique, true); }],
      [create('ttl_review', [{ field: 'review_expiry', kind: 'asc' }], { expire_after_seconds: 120 }), index => assert.equal(index.ttl_seconds, 120)],
      [create('text_review', [{ field: 'title', kind: 'text' }]), index => assert.equal(JSON.parse(index.keys)._fts, 'text')],
      [create('geo_review', [{ field: 'location', kind: 'sphere' }]), index => assert.equal(JSON.parse(index.keys).location, '2dsphere')],
    ]) {
      const before = await review(primary.id, draft);
      assert.equal(await get(draft.name), undefined);
      await assert.rejects(apply(primary.id, before.token, '', ''), /PROD/);
      await apply(primary.id, before.token);
      await assert.rejects(apply(primary.id, before.token), /만료/);
      check(await get(draft.name));
      const impact = await review(primary.id, drop(draft.name));
      assert.equal(impact.unique, draft.unique);
      assert.equal(impact.ttl_seconds, draft.expire_after_seconds);
      await assert.rejects(apply(primary.id, impact.token), /DROP/);
      await apply(primary.id, impact.token, 'DROP');
      assert.equal(await get(draft.name), undefined);
    }

    const old = create('concurrent_review', [{ field: 'old_field', kind: 'asc' }]);
    await apply(primary.id, (await review(primary.id, old)).token);
    const stale = await review(primary.id, drop(old.name));
    await apply(other.id, (await review(other.id, drop(old.name))).token, 'DROP');
    await apply(other.id, (await review(other.id, create(old.name, [{ field: 'new_field', kind: 'asc' }]))).token);
    await assert.rejects(apply(primary.id, stale.token, 'DROP'), /바뀌었습니다/);
    assert.deepEqual(Object.keys(JSON.parse((await get(old.name)).keys)), ['new_field']);

    const name = 'option_review';
    await apply(primary.id, (await review(primary.id, create(name, [{ field: 'option_expiry', kind: 'asc' }]))).token);
    await assert.rejects(review(primary.id, modify(name, false, null)), /변경할 인덱스 옵션/);
    const planned = await review(primary.id, modify(name, true, 120));
    assert.equal(JSON.parse(planned.previous_definition).expireAfterSeconds, undefined);
    assert.equal(JSON.parse(planned.definition).hidden, true);
    assert.equal(planned.ttl_may_expire_documents, true);
    assert.equal(planned.visibility_changed, true);
    assert.equal((await get(name)).ttl_seconds, null);
    await assert.rejects(apply(primary.id, planned.token, '', ''), /PROD/);
    await apply(primary.id, planned.token);
    assert.equal((await get(name)).hidden, true);
    assert.equal((await get(name)).ttl_seconds, 120);
    const staleOptions = await review(primary.id, modify(name, false, 60));
    const extend = await review(other.id, modify(name, null, 300));
    assert.equal(extend.ttl_may_expire_documents, false);
    await apply(other.id, extend.token);
    await assert.rejects(apply(primary.id, staleOptions.token), /바뀌었습니다/);
    assert.equal((await get(name)).ttl_seconds, 300);
    assert.equal((await get(name)).hidden, true);
    await apply(primary.id, (await review(primary.id, modify(name, false, 60))).token);
    assert.equal((await get(name)).ttl_seconds, 60);
    assert.equal((await get(name)).hidden, false);
  } finally {
    await command('close_mongo', { id: primary.id });
    await command('close_mongo', { id: other.id });
  }
}

async function verifyIndexEditor(page, workspace, detail) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  await button(workspace, 'records 컬렉션').click();
  await button(detail, '인덱스').click();
  await button(detail, '인덱스 생성').click();
  const create = page.getByRole('dialog', { name: 'MongoDB 인덱스 생성', exact: true });
  await create.getByLabel('인덱스 이름', { exact: true }).fill('ui_ttl');
  await create.getByLabel('필드 경로', { exact: true }).fill('ui_expiry');
  await create.getByLabel('TTL (초)', { exact: true }).fill('60');
  await button(create, '생성 검토').click();
  await create.getByText(/이미 만료된 문서/).waitFor();
  assert.equal(await button(create, '인덱스 생성 적용').isDisabled(), true);
  await create.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await button(create, '인덱스 생성 적용').click();
  await create.waitFor({ state: 'detached' });
  await detail.getByRole('rowheader', { name: 'ui_ttl', exact: true }).waitFor();
  await button(detail, 'ui_ttl 인덱스 옵션 변경').click();
  const modify = page.getByRole('dialog', { name: 'MongoDB 인덱스 옵션 변경', exact: true });
  assert.equal(await button(modify, '옵션 변경 검토').isDisabled(), true);
  await modify.getByRole('checkbox', { name: '쿼리 플래너에서 숨기기', exact: true }).check();
  await modify.getByRole('checkbox', { name: 'TTL 변경', exact: true }).check();
  await modify.getByLabel('TTL (초)', { exact: true }).fill('30');
  await button(modify, '옵션 변경 검토').click();
  await modify.getByLabel('변경 전 인덱스 정의', { exact: true }).filter({ hasText: /60/u }).waitFor();
  await modify.getByLabel('변경 후 인덱스 정의', { exact: true }).filter({ hasText: /30/u }).waitFor();
  await modify.getByText(/쿼리 플래너에서 이 인덱스를 제외/u).waitFor();
  await modify.getByText(/이미 만료된 문서/u).waitFor();
  await modify.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await button(modify, '인덱스 옵션 변경 적용').click();
  await modify.waitFor({ state: 'detached' });
  await detail.getByRole('rowheader', { name: /ui_ttl.*숨김/u }).waitFor();
  await detail.getByRole('cell', { name: '30초', exact: true }).first().waitFor();
  await button(detail, 'ui_ttl 인덱스 삭제').click();
  const drop = page.getByRole('dialog', { name: 'MongoDB 인덱스 삭제', exact: true });
  await button(drop, '삭제 영향 조회').click();
  await drop.getByText(/TTL 자동 만료가 중단/).waitFor();
  await drop.getByLabel('인덱스 삭제 승인', { exact: true }).fill('DROP');
  assert.equal(await button(drop, '검토한 인덱스 삭제').isDisabled(), true);
  await drop.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await button(drop, '검토한 인덱스 삭제').click();
  await drop.waitFor({ state: 'detached' });
  await detail.getByRole('rowheader', { name: /ui_ttl/u }).waitFor({ state: 'detached' });
}

async function verifyFindBuilder(page, detail) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  const count = button(detail, '일치 건수 조회');
  const countText = value => detail.getByText(`일치 문서 ${value}개`, { exact: true });
  const filter = detail.getByLabel('필터 JSON');
  await filter.fill('{"rank":{"$lt":20}}');
  await count.click();
  await countText(3).waitFor();
  await filter.fill('{"rank":{"$gte":20}}');

  await button(detail, '찾기 빌더').click();
  const builder = page.getByRole('dialog', { name: 'MongoDB 찾기 빌더', exact: true });
  const condition = builder.getByRole('group', { name: '검색 조건', exact: true });
  const combine = builder.getByRole('checkbox', { name: '기존 필터도 함께 적용', exact: true });
  assert.equal(await combine.isChecked(), true);
  await condition.getByLabel('일치 방식').selectOption('any');
  await condition.getByLabel('필드', { exact: true }).fill('title');
  await condition.getByLabel('값', { exact: true }).fill('문서 22');
  await button(condition, '하위 그룹 추가').click();
  const group = builder.getByRole('group', { name: '하위 그룹', exact: true });
  await group.getByLabel('필드', { exact: true }).fill('rank');
  await group.getByLabel('연산자').selectOption('in');
  const list = group.getByLabel('목록 (Extended JSON)');
  await list.fill('[21]');
  await button(group, '조건 추가').click();
  await group.getByLabel('필드', { exact: true }).nth(1).fill('exact');
  await group.getByLabel('값 형식').selectOption('json');
  await group.getByLabel('값', { exact: true }).fill('{"$numberLong":"9223372036854775807"}');
  await button(builder, '조회 적용').click();
  await builder.waitFor({ state: 'detached' });
  const compiled = JSON.parse(await filter.inputValue());
  assert.equal(compiled.$and[1].$or[1].$and[1].exact.$eq.$numberLong, '9223372036854775807');
  assert.equal(await countText(3).count(), 0);
  await count.click();
  await countText(2).waitFor();
  const documents = detail.getByRole('list', { name: 'MongoDB 문서', exact: true });
  assert.equal(await documents.getByRole('listitem').count(), 2);
  const shown = await documents.getByLabel('Canonical Extended JSON', { exact: true }).first().textContent();
  assert.deepEqual(JSON.parse(shown), { rank: { $numberInt: '22' } });

  await button(detail, '찾기 빌더').click();
  assert.equal(await list.inputValue(), '[21]');
  await list.fill('21');
  await button(builder, '조회 적용').click();
  await builder.getByRole('alert').filter({ hasText: 'Extended JSON 배열' }).waitFor();
  await button(builder, '취소').click();
  await countText(2).waitFor();
}

async function verifyDocumentCommands(command, open, reader, writer, port, ca) {
  const database = 'visible';
  const collection = 'edit_records';
  const begin = (id, change, target = collection) => command('begin_mongo_document_edit', { id, database, collection: target, change });
  const review = (id, draft, input = draft.draft ?? '') => command('review_mongo_document_edit', { id, token: draft.token, input });
  const apply = (id, prepared, confirmation = 'PROD', approval = '') =>
    command('apply_mongo_document_edit', { id, token: prepared.token, confirmation, approval });
  const rows = (id, name = collection) => command('mongo_documents', { id, database, collection: name, query: {} });
  const first = await open(writer, editSecret, 'PROD', true);
  const second = await open(writer, editSecret, 'PROD', true);
  const limited = await open(reader, secret, 'PROD', true);
  try {
    assert.equal(first.allow_edits, true);
    const denied = await review(limited.id, await begin(limited.id, { kind: 'insert' }), '{"title":"denied"}');
    await assert.rejects(apply(limited.id, denied), /쓰기 권한/);
    await assert.rejects(begin(first.id, { kind: 'insert' }, 'recent_records'), /일반 MongoDB 컬렉션/);
    const originalId = (await rows(first.id)).items[0].id;
    assert.equal(originalId, '{"zone":"west","number":{"$numberLong":"7"}}');
    const target = { document_id: originalId };
    const obsolete = await review(first.id, await begin(first.id, { kind: 'delete', ...target }));
    const rival = await begin(second.id, { kind: 'replace', ...target });
    assert.match(rival.draft, /9223372036854775807/);
    const next = JSON.parse(rival.draft);
    next.z.values[0].precision = { $numberDouble: '5.0' };
    const changedType = await review(second.id, rival, JSON.stringify(next));
    assert.equal((await apply(second.id, changedType)).affected_count, 1);
    await assert.rejects(apply(first.id, obsolete, 'PROD', 'DELETE'), /변경되었거나/);
    assert.equal(JSON.parse((await rows(first.id)).items[0].json).z.values[0].precision.$numberDouble, '5.0');

    const generationDraft = await begin(first.id, { kind: 'insert' }, 'edit_generation');
    const oldCollection = await review(first.id, generationDraft, '{"title":"wrong-generation"}');
    run(python, [path.join(__dirname, 'mongo-fixture.py'), String(port), ca, 'recreate_edit_collection']);
    await assert.rejects(apply(first.id, oldCollection), /변경되었거나/);
    const recreated = await rows(first.id, 'edit_generation');
    assert.deepEqual(recreated.items.map(item => JSON.parse(item.json)._id), ['seed']);

    const newDocument = await begin(first.id, { kind: 'insert' });
    const input = '{"_id":"write-fixture","z":[{"n":{"$numberLong":"9223372036854775807"}}]}';
    const superseded = await review(first.id, newDocument, input);
    await assert.rejects(review(first.id, newDocument, '{"z":[{"n":1,"n":2}]}'), /중복/);
    await assert.rejects(apply(first.id, superseded), /다시 검토/);
    const insertion = await review(first.id, newDocument, input);
    await assert.rejects(apply(first.id, insertion, ''), /PROD/);
    assert.equal((await rows(first.id)).items.length, 1);
    assert.equal((await apply(first.id, insertion)).affected_count, 1);
    await assert.rejects(apply(first.id, insertion), /다시 검토/);
    const deleting = await begin(first.id, { kind: 'delete', document_id: '"write-fixture"' });
    const deletion = await review(first.id, deleting);
    await assert.rejects(apply(first.id, deletion), /DELETE/);
    assert.equal((await apply(first.id, deletion, 'PROD', 'DELETE')).affected_count, 1);
    assert.equal((await rows(first.id)).items.length, 1);
  } finally {
    for (const item of [first, second, limited]) await command('close_mongo', { id: item.id });
  }
}

async function verifyDocumentEditor(page, workspace, detail) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  const dialog = name => page.getByRole('dialog', { name, exact: true });
  await button(workspace, 'MongoDB 연결').click();
  const login = dialog('MongoDB 연결');
  await login.getByLabel('MongoDB 암호').fill(editSecret);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('checkbox', { name: '이 연결에서 문서 편집 허용', exact: true }).check();
  await button(login, '연결').click();
  await login.waitFor({ state: 'detached' });
  await button(workspace, 'transfer_validated 컬렉션').click();
  await button(detail, '문서 가져오기').click();
  const importing = dialog('MongoDB 문서 가져오기');
  const importPath = path.join(root, 'mongo-ui-import.jsonl');
  fs.writeFileSync(importPath, '{"qty":7,"label":"파일에서 추가"}\n');
  await importing.getByLabel('가져올 JSON 파일 경로').fill(importPath);
  await button(importing, '파일 검토').click();
  await importing.getByLabel('문서 1 미리보기').filter({ hasText: '파일에서 추가' }).waitFor();
  assert.equal(await button(importing, '검토한 문서 추가').isDisabled(), true);
  await importing.getByLabel('운영 환경 확인').fill('PROD');
  assert.equal(await button(importing, '검토한 문서 추가').isEnabled(), true);
  await button(importing, '검토한 문서 추가').click();
  await importing.waitFor({ state: 'detached' });
  await detail.getByRole('status').getByText(/가져오기 완료.*저장 확인 1개/).waitFor();
  const imported = detail.getByLabel('Canonical Extended JSON').filter({ hasText: '파일에서 추가' });
  await imported.waitFor({ state: 'attached' });
  if (!await imported.isVisible()) await imported.locator('..').locator('summary').click();
  await imported.waitFor();
  const csvPath = path.join(root, 'mongo-ui-import.csv');
  fs.writeFileSync(csvPath, 'qty,title,discard\r\n8,CSV로 추가,unused\r\n');
  await button(detail, '문서 가져오기').click();
  await importing.getByLabel('파일 형식').selectOption('csv');
  await importing.getByLabel('가져올 CSV 파일 경로').fill(csvPath);
  await button(importing, 'CSV 열 읽기').click();
  const mapping = importing.getByRole('table', { name: 'CSV 열 매핑', exact: true });
  await mapping.getByLabel('1열 BSON 타입').selectOption('int32');
  await mapping.getByLabel('2열 대상 필드').fill('label');
  await mapping.getByLabel('3열 BSON 타입').selectOption('skip');
  await button(importing, '파일 검토').click();
  const previewCsv = importing.getByLabel('문서 1 미리보기').filter({ hasText: 'CSV로 추가' });
  await previewCsv.waitFor();
  const csvDoc = JSON.parse(await previewCsv.textContent());
  assert.deepEqual(csvDoc.qty, { $numberInt: '8' });
  assert.equal(csvDoc.label, 'CSV로 추가');
  assert.equal(Object.keys(csvDoc).length, 3);
  await importing.getByLabel('운영 환경 확인').fill('PROD');
  await button(importing, '검토한 문서 추가').click();
  await importing.waitFor({ state: 'detached' });
  await detail.getByRole('status').getByText(/가져오기 완료.*저장 확인 1개/).waitFor();
  const importedCsv = detail.getByLabel('Canonical Extended JSON').filter({ hasText: 'CSV로 추가' });
  await importedCsv.waitFor({ state: 'attached' });
  if (!await importedCsv.isVisible()) await importedCsv.locator('..').locator('summary').click();
  await importedCsv.waitFor();
  await button(workspace, 'edit_records 컬렉션').click();
  await detail.getByText('필터 및 정렬', { exact: true }).click();
  await detail.getByLabel('표시 필드 JSON').fill('{"title":1}');
  await button(detail, '조회 적용').click();
  const preview = detail.getByLabel('Canonical Extended JSON').first();
  await preview.waitFor();
  assert.deepEqual(Object.keys(JSON.parse(await preview.textContent())).sort(), ['_id', 'title']);
  await button(detail, '1행 문서 수정').click();
  const edit = dialog('MongoDB 문서 수정');
  const input = edit.getByLabel('문서 Extended JSON', { exact: true });
  await input.waitFor().catch(async error => { throw new Error(await edit.innerText(), { cause: error }); });
  const original = await input.inputValue();
  const source = JSON.parse(original);
  assert.equal(source.exact.$numberLong, '9223372036854775807');
  assert.equal(source.z['a.b'], 'literal');
  await input.fill('{"nested":');
  await button(edit, '그리드').click();
  await edit.getByRole('alert').waitFor();
  assert.equal(await input.inputValue(), '{"nested":');
  await input.fill(original);
  await verifyStructuredDraft(edit, input, button);
  await button(edit, '변경 검토').click();
  await edit.getByRole('region', { name: '변경 후 문서', exact: true }).getByText(/편집한 문서/u).waitFor();
  assert.equal(await button(edit, '검토한 변경 적용').isDisabled(), true);
  await edit.getByLabel('운영 환경 확인').fill('PROD');
  await button(edit, '검토한 변경 적용').click();
  await edit.waitFor({ state: 'detached' });
  await preview.filter({ hasText: '편집한 문서' }).waitFor();

  await button(detail, '1행 문서 복제').click();
  const copy = dialog('MongoDB 문서 복제');
  const copyInput = copy.getByLabel('문서 Extended JSON', { exact: true });
  await copyInput.waitFor();
  const copied = JSON.parse(await copyInput.inputValue());
  assert.equal('_id' in copied, false);
  assert.deepEqual(copied.z.values[1], { new_field: true });
  assert.equal(copied.z.values.at(-1), 'keep');
  assert.equal(copied.z['literal.dot'], 'literal');
  assert.equal(copied.added_long.$numberLong, '9223372036854775806');
  copied.title = '복제 문서';
  await copyInput.fill(JSON.stringify(copied));
  await button(copy, '변경 검토').click();
  await copy.getByLabel('운영 환경 확인').fill('PROD');
  await button(copy, '검토한 변경 적용').click();
  await copy.waitFor({ state: 'detached' });
  const second = detail.getByRole('list', { name: 'MongoDB 문서', exact: true }).getByRole('listitem').nth(1);
  await second.locator('summary').click();
  assert.equal(JSON.parse(await second.getByLabel('Canonical Extended JSON').textContent()).title, '복제 문서');
  await button(second, '2행 문서 삭제').click();
  const deleting = dialog('MongoDB 문서 삭제');
  await button(deleting, '변경 검토').click();
  await deleting.getByLabel('운영 환경 확인').fill('PROD');
  assert.equal(await button(deleting, '검토한 변경 적용').isDisabled(), true);
  await deleting.getByLabel('삭제 확인').fill('DELETE');
  await button(deleting, '검토한 변경 적용').click();
  await deleting.waitFor({ state: 'detached' });
  await second.waitFor({ state: 'detached' });

  await button(detail, '문서 삽입').click();
  const newDoc = dialog('MongoDB 문서 삽입');
  await newDoc.getByLabel('문서 Extended JSON', { exact: true }).fill('{"title":"새 문서"}');
  await button(newDoc, '변경 검토').click();
  await newDoc.getByRole('region', { name: '변경 후 문서', exact: true }).getByText(/\$oid/u).waitFor();
  await newDoc.getByLabel('운영 환경 확인').fill('PROD');
  await button(newDoc, '검토한 변경 적용').click();
  await newDoc.waitFor({ state: 'detached' });
  await second.locator('summary').click();
  assert.equal(JSON.parse(await second.getByLabel('Canonical Extended JSON').textContent()).title, '새 문서');
  await button(workspace, 'MongoDB 연결 끊기').click();
}

async function verifyStructuredDraft(edit, input, button) {
  await button(edit, '트리').click();
  const tree = edit.getByRole('group', { name: '문서 트리', exact: true });
  await button(tree, '문서._id 펼치기').click();
  await button(tree, '문서._id.number 선택').click();
  await edit.getByText('_id 유지', { exact: true }).waitFor();
  assert.equal(await button(edit, '값 바꾸기').count(), 0);
  await button(tree, '문서.z 펼치기').click();
  await button(tree, '문서.z["a.b"] 선택').click();
  await button(edit, '이름 변경').click();
  await edit.getByLabel('필드 이름', { exact: true }).fill('literal.dot');
  assert.equal(await button(edit, '변경 검토').isDisabled(), true);
  await button(edit, '초안에 반영').click();
  await button(tree, '문서.z["literal.dot"] 선택').waitFor();
  await button(tree, '문서.z.values 선택').click();
  await button(edit, '항목 추가').click();
  const value = edit.getByLabel('값 Extended JSON', { exact: true });
  await value.fill('{"new_field":true}');
  await button(edit, '초안에 반영').click();
  await tree.getByRole('button', { name: '문서.z.values[2] 선택', pressed: true, exact: true }).waitFor();
  await button(edit, '위로 이동').click();
  await tree.getByRole('button', { name: '문서.z.values[1] 선택', pressed: true, exact: true }).waitFor();

  await button(edit, '그리드').click();
  const grid = edit.getByRole('table', { name: '문서 그리드', exact: true });
  const path = edit.getByRole('navigation', { name: '문서 경로', exact: true });
  await grid.getByRole('rowheader', { name: 'new_field', exact: true }).waitFor();
  await button(path, '문서').click();
  await button(grid, '문서.title 값 편집').click();
  await value.fill('"편집한 문서"');
  await button(edit, '초안에 반영').click();
  await value.waitFor({ state: 'detached' });
  await button(path, '문서').click();
  await button(edit, '필드 추가').click();
  await edit.getByLabel('필드 이름', { exact: true }).fill('added_long');
  await edit.getByLabel('BSON 값 예시', { exact: true }).selectOption({ label: 'Int64' });
  assert.equal(await value.inputValue(), '{"$numberLong":"0"}');
  await value.fill('{"$numberLong":"9223372036854775806"}');
  await button(edit, '초안에 반영').click();
  await grid.getByRole('rowheader', { name: 'added_long', exact: true }).waitFor();
  await button(edit, 'JSON').click();
  const changed = JSON.parse(await input.inputValue());
  assert.equal(changed.title, '편집한 문서');
  assert.equal(changed.exact.$numberLong, '9223372036854775807');
  assert.equal(changed.added_long.$numberLong, '9223372036854775806');
  assert.deepEqual(changed.z.values[1], { new_field: true });
}

async function verifyPipeline(page, detail) {
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  const dialog = name => page.getByRole('dialog', { name, exact: true });
  await button(detail, '집계 파이프라인').click();
  const editor = detail.getByRole('region', { name: 'MongoDB 집계 파이프라인', exact: true });
  const results = editor.getByRole('region', { name: 'MongoDB 집계 미리보기 결과' });
  const addOperator = editor.getByLabel('추가할 집계 연산자', { exact: true });
  const stageList = editor.getByRole('list', { name: '집계 단계', exact: true });
  const expressions = ['{"rank":{"$gte":20},"title":{"$exists":true}}', '{"rank":1,"_id":0}', '{"rank":-1}', '1'];
  for (const [index, operator] of ['$match', '$project', '$sort', '$limit'].entries()) {
    await addOperator.selectOption(operator);
    await button(editor, '단계 추가').click();
    await editor.getByLabel(`${index + 1}단계 Extended JSON`, { exact: true }).fill(expressions[index]);
  }
  await button(editor, '2단계까지 미리보기').click();
  await results.getByRole('heading', { name: '2단계까지 미리보기', exact: true }).waitFor();
  await results.getByText('문서 3개', { exact: true }).waitFor();
  await button(editor, '전체 미리보기').click();
  await results.getByText('문서 1개', { exact: true }).waitFor();
  const projected = await results.getByLabel('Canonical Extended JSON').first().textContent();
  assert.equal(JSON.parse(projected).rank.$numberInt, '22');
  await button(editor, '2단계 위로 이동').click();
  assert.equal(await editor.getByLabel('1단계 연산자', { exact: true }).inputValue(), '$project');
  await button(editor, '전체 미리보기').click();
  await results.getByText('집계 결과가 없습니다.', { exact: true }).waitFor();
  await button(editor, '1단계 아래로 이동').click();
  await editor.getByRole('checkbox', { name: '4단계 활성화', exact: true }).uncheck();
  await button(editor, '전체 미리보기').click();
  await results.getByText('문서 3개', { exact: true }).waitFor();

  await button(editor, '저장').click();
  const save = dialog('파이프라인 저장');
  await save.getByLabel('파이프라인 이름', { exact: true }).fill('랭크 검토');
  await button(save, '프로젝트에 저장').click();
  await editor.getByText('랭크 검토 파이프라인을 저장했습니다.', { exact: true }).waitFor();
  await button(editor, 'JSON 교환').click();
  const exchange = dialog('파이프라인 JSON 교환');
  const shared = await exchange.getByLabel('내보낼 파이프라인 JSON', { exact: true }).inputValue();
  assert.deepEqual(JSON.parse(shared).stages.map(item => item.expression), expressions);
  assert.equal(JSON.parse(shared).stages[3].enabled, false);
  await button(exchange, '닫기').click();
  await button(editor, '4단계 제거').click();
  assert.equal(await stageList.getByRole('listitem').count(), 3);
  await button(editor, 'JSON 교환').click();
  await button(exchange, '가져오기').click();
  const incoming = exchange.getByLabel('가져올 파이프라인 JSON', { exact: true });
  await incoming.fill('{"format":"other"}');
  await button(exchange, '편집기에 가져오기').click();
  await exchange.getByRole('alert').waitFor();
  await incoming.fill(shared);
  await button(exchange, '편집기에 가져오기').click();
  await exchange.waitFor({ state: 'detached' });
  assert.equal(await stageList.getByRole('listitem').count(), 4);
  assert.equal(await results.count(), 0);
  await button(editor, '4단계 제거').click();
  await button(editor, '저장된 파이프라인').click();
  const library = dialog('저장된 파이프라인');
  await button(library, '편집기에 불러오기').click();
  await library.waitFor({ state: 'detached' });
  assert.equal(await stageList.getByRole('listitem').count(), 4);
  assert.equal(await editor.getByRole('checkbox', { name: '4단계 활성화', exact: true }).isChecked(), false);
  assert.equal(await results.count(), 0);
}

async function verifyMongoCredentials(page, port, ca) {
  assert.ok(toolsDirectory, 'Set STACKPORT_MONGO_TOOLS_BIN to verify saved archive credentials.');
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: 'MongoDB 암호 보관 검증' });
  const input = { name: '암호 보관 검증', uri: `mongodb://localhost:${port}/visible?authSource=admin&directConnection=true`,
    username: 'index_editor', auth_database: null, environment: 'PROD', tls: true, ca_path: ca };
  let profile = await command('create_mongo_profile', { projectId: project.id, input });
  const args = (target = profile) => ({ profileId: target.id, revision: target.revision });
  const status = () => command('mongo_credential_status', args());
  const open = (options, target = profile) => command('open_mongo', { ...args(target), confirmation: 'PROD', ...options });
  const close = session => command('close_mongo', { id: session.id });
  const useSaved = { password: null, useSavedPassword: true };
  const empty = { supported: true, stored: false, usable: false };
  const named = name => ({ name, exact: true });
  const workspace = page.getByRole('region', named('MongoDB 작업 공간'));
  const login = page.getByRole('dialog', named('MongoDB 연결'));
  const openLogin = () => workspace.getByRole('button', named('MongoDB 연결')).click();
  const disconnect = () => workspace.getByRole('button', named('MongoDB 연결 끊기')).click();

  try {
    await close(await open({ password: indexSecret }));
    assert.deepEqual(await status(), empty);
    await assert.rejects(open({ password: 'wrong-mongo-password', rememberPassword: true }), /암호|TLS/);
    assert.deepEqual(await status(), empty);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await page.getByRole('button', named('MongoDB 암호 보관 검증 열기')).click();
    await openLogin();
    const remember = login.getByRole('checkbox', named('연결 성공 후 Windows에 암호 저장'));
    await remember.waitFor();
    assert.equal(await remember.isChecked(), false);
    await remember.check();
    await login.getByLabel('MongoDB 암호', { exact: true }).fill(indexSecret);
    await login.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await login.getByRole('button', named('연결')).click();
    await login.waitFor({ state: 'detached' });
    await disconnect();
    assert.deepEqual(await status(), { supported: true, stored: true, usable: true });
    await assert.rejects(open({ ...useSaved, confirmation: '' }), /PROD/);
    await assert.rejects(open({ ...useSaved, password: indexSecret }), /암호를 선택하세요/);

    await withSecondDesktopInstance(root, async invoke => {
      const session = await invoke('open_mongo', { ...args(), ...useSaved, confirmation: 'PROD' });
      try {
        assert.equal(session.database, 'visible');
        assert.equal(session.credential_warning, null);
        assert.ok(!JSON.stringify(session).includes(indexSecret));
        const catalogs = await invoke('mongo_collections', { id: session.id, database: 'visible', search: 'records', page: 0 });
        assert.ok(catalogs.items.some(item => item.name === 'records'));
      } finally {
        await invoke('close_mongo', { id: session.id });
      }
    });

    await openLogin();
    await login.getByRole('checkbox', named('저장한 암호 사용')).check();
    assert.equal(await login.getByLabel('MongoDB 암호', { exact: true }).count(), 0);
    await login.getByRole('checkbox', named('이 연결에서 컬렉션·뷰 관리 허용')).check();
    await login.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await login.getByRole('button', named('연결')).click();
    await login.waitFor({ state: 'detached' });
    await verifyMongoArchiveEditor(page, workspace, workspace.getByRole('region', named('MongoDB 컬렉션 상세')), true);
    await disconnect();

    await openLogin();
    await login.getByRole('button', named('저장한 암호 삭제')).click();
    await login.getByText('저장한 암호를 삭제했습니다.', { exact: true }).waitFor();
    assert.deepEqual(await status(), empty);
    await assert.rejects(open(useSaved), /저장된 MongoDB 암호가 없습니다/);

    await close(await open({ password: indexSecret, rememberPassword: true }));
    const previous = profile;
    profile = await command('update_mongo_profile', { id: profile.id, revision: profile.revision,
      input: { ...input, name: '설정 변경됨', username: null, uri: input.uri.replace('authSource=admin&', '') } });
    assert.deepEqual(await status(), { supported: true, stored: true, usable: false });
    await assert.rejects(open(useSaved, previous), /연결이 변경/);
    await assert.rejects(open(useSaved), /저장된 MongoDB 암호가 없습니다/);
    for (const file of ['workspace.sqlite', 'workspace.sqlite-wal']) {
      const target = path.join(process.env.STACKPORT_DATA_DIR, file);
      if (fs.existsSync(target)) assert.equal(fs.readFileSync(target).includes(indexSecret), false);
    }
    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await page.getByRole('button', named('MongoDB 설정 변경됨 열기')).click();
    await openLogin();
    await login.getByRole('button', named('저장한 암호 삭제')).click();
    await login.getByText('저장한 암호를 삭제했습니다.', { exact: true }).waitFor();
    assert.equal(await login.getByLabel('MongoDB 암호', { exact: true }).count(), 0);
    assert.deepEqual(await status(), empty);
  } finally {
    await command('forget_mongo_password', args());
  }
}

async function verifyMongoBackupPlans(page, port, ca, authenticated) {
  assert.ok(toolsDirectory, 'Set STACKPORT_MONGO_TOOLS_BIN to verify MongoDB backups.');
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: 'MongoDB 예약 검증' });
  const database = 'archive_data';
  const settings = { name: '아카이브 예약', uri: `mongodb://localhost:${port}/visible?directConnection=true`,
    username: authenticated ? 'archive_restorer' : null, auth_database: authenticated ? 'admin' : null,
    environment: 'PROD', tls: true, ca_path: ca };
  const create = input => command('create_mongo_profile', { projectId: project.id, input });
  const profile = await create(settings);
  const credential = { profileId: profile.id, revision: profile.revision };
  const target = { profileId: profile.id, profileRevision: profile.revision, confirmation: 'PROD' };
  const state = () => command('mongo_backup_plan', { profileId: profile.id });
  const directory = path.join(root, '예약 백업');
  fs.mkdirSync(directory);
  const input = { directory, prefix: 'fixture', retention_days: 7, interval_minutes: null, next_at: null };
  const save = { ...target, database, tools: toolsDirectory, input };
  const artifact = run => {
    assert.equal(run.status, 'succeeded', run.message);
    assert.equal(run.engine, 'MongoDB');
    assert.match(run.path, /\.archive\.gz$/u);
    const contents = fs.readFileSync(run.path);
    assert.deepEqual(contents.subarray(0, 2), Buffer.from([0x1f, 0x8b]));
    assert.equal(run.size_bytes, contents.length);
    assert.equal(run.artifact.sha256, createHash('sha256').update(contents).digest('hex'));
    assert.ok(run.expires_at > run.finished_at);
  };
  await assert.rejects(command('save_mongo_backup_plan', { ...save, confirmation: '' }), /PROD/);
  await assert.rejects(command('save_mongo_backup_plan', { ...save, database: 'admin' }), /일반 MongoDB 데이터베이스/);
  if (!authenticated) {
    const plan = (await command('save_mongo_backup_plan', save)).plan;
    assert.equal(plan.mongo_database, database);
    artifact(await command('run_mongo_backup_plan', { ...target, revision: plan.revision }));
    return;
  }

  try {
    await assert.rejects(command('save_mongo_backup_plan', save), /자격 증명/);
    const login = await command('open_mongo', { ...credential, password: archiveSecret, rememberPassword: true, confirmation: 'PROD' });
    assert.equal(login.database, 'visible');
    assert.equal(login.credential_warning, null);
    await command('close_mongo', { id: login.id });
    assert.equal((await state()).plan, null);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await page.getByRole('button', { name: 'MongoDB 아카이브 예약 열기', exact: true }).click();
    await page.getByRole('region', { name: 'MongoDB 작업 공간', exact: true }).getByRole('button', { name: '백업 계획', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'MongoDB 백업 계획', exact: true });
    await dialog.getByLabel('백업 데이터베이스').fill(database);
    await dialog.getByLabel('MongoDB Database Tools 폴더').fill(toolsDirectory);
    await dialog.getByLabel('저장 폴더').fill(directory);
    await dialog.getByLabel('파일 이름 규칙').fill('{prefix}-{engine}-{trigger}');
    await dialog.getByRole('button', { name: '이름 미리보기' }).click();
    await dialog.getByText(/mongo-backup-mongodb-scheduled.*\.archive\.gz/).waitFor();
    await dialog.getByLabel('운영 백업 확인').fill('PROD');
    await dialog.getByRole('button', { name: '용량 확인' }).click();
    await dialog.getByText(/원본 크기.*사용 가능/).waitFor();
    await dialog.getByRole('button', { name: '계획 검증' }).click();
    const report = dialog.getByRole('region', { name: '백업 계획 검증 결과' });
    await report.getByText(/archive_data 데이터베이스와 용량 정보를 확인했습니다/).waitFor();
    await report.getByText(/mongodump와 mongorestore.*확인했습니다/).waitFor();
    assert.deepEqual(fs.readdirSync(directory), []);

    const first = await page.evaluate(() => {
      const time = new Date(Date.now() + 8000);
      return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
    });
    await dialog.getByLabel('첫 실행 (이 장치 시각)', { exact: true }).fill(first);
    await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
    await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
    await dialog.getByRole('region', { name: '백업 실행 이력' }).getByText(/^무결성 검사 통과 · 예약 실행/).waitFor({ timeout: 30000 });
    const [run] = (await state()).runs;
    assert.equal(run.scheduled_at, Date.parse(first) / 1000);
    artifact(run);
    await page.locator('#workspace-status').getByText('MongoDB 예약 백업 완료', { exact: true }).waitFor();
    await command('verify_sqlite_backup_file', { profileId: profile.id, runId: run.id });

    await dialog.getByRole('button', { name: '예약 중지', exact: true }).click();
    await dialog.getByText('예약 실행을 중지했습니다.', { exact: true }).waitFor();
    const paused = (await state()).plan;
    assert.equal(paused.next_at, null);
    assert.equal(paused.mongo_database, database);
    const runManual = () => command('run_mongo_backup_plan', { ...target, revision: paused.revision });
    artifact(await runManual());

    const restore = await command('open_mongo', { ...credential, useSavedPassword: true, confirmation: 'PROD', allowNamespaces: true });
    const request = () => command('prepare_query');
    try {
      const preview = await command('preview_mongo_restore', { id: restore.id, request: await request(),
        input: { source: run.path, directory: toolsDirectory, database: 'schedule_copy', collection: null } });
      assert.equal(preview.sha256, run.artifact.sha256);
      assert.equal(preview.database_sources[0].name, database);
      assert.equal(preview.database_sources[0].views, 2);
      const copied = await command('apply_mongo_restore', { id: restore.id, request: await request(), token: preview.token,
        sourceDatabase: database, sourceCollection: null, useSavedPassword: true, confirmation: 'PROD' });
      const read = db => command('mongo_documents', { id: restore.id, database: db, collection: 'readings', query: { sort_field: '_id' } });
      assert.deepEqual(await read(copied.database), await read(database));
      assert.equal(copied.restored_database.collections, 4);
    } finally {
      await command('close_mongo', { id: restore.id });
    }

    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await page.getByRole('button', { name: '작업 기록', exact: true }).click();
    await page.getByRole('button', { name: '백업 실행', exact: true }).click();
    const row = page.getByRole('region', { name: '백업 실행 기록', exact: true }).getByRole('listitem')
      .filter({ hasText: 'MongoDB 예약 검증 · MongoDB · 예약 실행' });
    await row.getByRole('button', { name: '백업 계획 열기' }).click();
    assert.equal(await dialog.getByLabel('백업 데이터베이스').inputValue(), database);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await command('forget_mongo_password', credential);
    const missing = await runManual();
    assert.equal(missing.status, 'failed');
    assert.match(missing.message, /저장된 MongoDB 암호/u);
    await command('update_mongo_profile', { id: profile.id, revision: profile.revision, input: { ...settings, name: '변경된 연결' } });
    assert.equal((await state()).plan.requires_review, true);
    const files = fs.readdirSync(directory);
    assert.equal(files.length, 2);
    assert.ok(files.every(name => name.endsWith('.archive.gz')));
  } finally {
    await command('forget_mongo_password', credential).catch(() => {});
  }

  const sockets = new Set();
  const blocked = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  }).listen(0, '127.0.0.1');
  let pending;
  try {
    await once(blocked, 'listening');
    const unreachable = await create({ ...settings, name: '예약 백업 중단',
      uri: `mongodb://127.0.0.1:${blocked.address().port}/archive_data?directConnection=true`,
      username: null, auth_database: null, tls: false, ca_path: null });
    const scope = { ...target, profileId: unreachable.id, profileRevision: unreachable.revision };
    const plan = (await command('save_mongo_backup_plan', { ...save, ...scope })).plan;
    const connected = once(blocked, 'connection');
    pending = command('run_mongo_backup_plan', { ...scope, revision: plan.revision });
    await connected;
    const [active] = (await command('mongo_backup_plan', { profileId: scope.profileId })).runs;
    assert.equal(active.can_cancel, true);
    assert.equal(await command('cancel_backup_plan_run', { profileId: scope.profileId, runId: active.id }), true);
    assert.equal((await pending).status, 'cancelled');
    assert.equal(fs.readdirSync(directory).length, 2);
  } finally {
    const closed = once(blocked, 'close');
    blocked.close();
    for (const socket of sockets) socket.destroy();
    await closed;
    await pending?.catch(() => {});
  }
}

async function main() {
  const port = await availablePort();
  const { ca, combined } = certificates();
  const db = path.join(root, 'mongo-data');
  fs.mkdirSync(db);
  const profileArgs = [];
  if (replica) {
    const keyFile = path.join(root, 'replica-membership.key');
    fs.writeFileSync(keyFile, randomBytes(756).toString('base64'), { mode: 0o600 });
    profileArgs.push('--replSet', 'stackport_fixture', '--keyFile', keyFile);
  }
  const noAuthPlan = process.env.STACKPORT_MONGO_PLAN_NO_AUTH === '1';
  const server = spawn(binary, ['--dbpath', db, '--bind_ip', '127.0.0.1', '--port', String(port), noAuthPlan ? '--noauth' : '--auth',
    '--tlsMode', 'requireTLS', '--tlsCertificateKeyFile', combined, '--tlsCAFile', ca, '--tlsAllowConnectionsWithoutCertificates',
    '--logpath', log, ...profileArgs], { cwd: root, windowsHide: true, stdio: 'ignore' });
  let browser;
  try {
    await once(server, 'spawn');
    let listening = false;
    for (let attempt = 0; attempt < 60 && server.exitCode === null; attempt++) {
      const socket = net.connect(port, '127.0.0.1');
      try { await once(socket, 'connect'); listening = true; break; } catch {} finally { socket.destroy(); }
      await delay(250);
    }
    assert.ok(listening, 'The isolated MongoDB server did not start.');
    run(python, [path.join(__dirname, 'mongo-fixture.py'), String(port), ca, ...(replica ? ['initialize_replica'] : [])]);
    if (process.env.STACKPORT_MONGO_MONITOR_ONLY === '1') {
      assert.ok(!noAuthPlan, 'Monitor tests require the authenticated fixture.');
      const { verifyMongoMonitor } = require('./mongo-monitor.cjs');
      await require('./database-workspace.cjs').runDatabaseWorkspace((page, invoke) =>
        verifyMongoMonitor(page, invoke, { python, port, ca, replica, root, secret }));
      console.log(`MongoDB Windows monitor passed (${replica ? 'replica set, read only' : 'standalone, confirmed interruption'}, TLS, scoped activity, permissions, connection metrics and profiler).`);
      return;
    }
    browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9369');
    if (process.env.STACKPORT_DB_PROFILE_TEST_ONLY === '1') {
      await require('./database-profile-test.cjs').verifyDatabaseProfileTest(browser.contexts()[0].pages()[0], {
        engine: 'mongo', secret, settings: {
          uri: `mongodb://localhost:${port}/visible?authSource=admin&directConnection=true`,
          username: 'catalog_reader', auth_database: null, tls: true, ca_path: ca,
        },
      });
      console.log('MongoDB draft connection verified TLS, login and collection access without saving a profile.');
      return;
    }
    if (process.env.STACKPORT_MONGO_PALETTE_ONLY === '1') {
      await verify(browser.contexts()[0].pages()[0], port, ca, true);
      console.log('MongoDB Windows palette and object favorites passed (scope, authenticated reopen, cancel, focus and unpin).');
      return;
    }
    if (noAuthPlan || process.env.STACKPORT_MONGO_PLAN_ONLY === '1') {
      await verifyMongoBackupPlans(browser.contexts()[0].pages()[0], port, ca, !noAuthPlan);
      console.log(noAuthPlan ? 'MongoDB no-auth plan passed.' : 'MongoDB backup plan passed (TLS, saved credentials, scheduling, history, and isolated archive restore).');
      return;
    }
    if (process.env.STACKPORT_MONGO_CREDENTIAL_ONLY === '1') {
      await verifyMongoCredentials(browser.contexts()[0].pages()[0], port, ca);
      console.log('MongoDB Windows credential flow passed (TLS, fresh process, native backup and restore, profile revision and removal).');
      return;
    }
    await verify(browser.contexts()[0].pages()[0], port, ca);
    console.log(`MongoDB Windows E2E passed (${replica ? 'replica set' : 'standalone'}, TLS, BSON, document transfer${toolsDirectory ? ', native archive backup and restore' : ''}, pipelines, document and index editing, and reviewed collection and view operations).`);
  } catch (cause) {
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').slice(-3500));
    throw cause;
  } finally {
    try { if (browser) await browser.close(); }
    finally { await stop(server); }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
