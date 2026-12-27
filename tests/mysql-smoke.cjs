const assert = require('node:assert/strict');
const { saveDefaultSet } = require('./parameter-set-fixture.cjs');
const { verifySqlDocumentTabs } = require('./sql-document-tabs.cjs');
const { optInToSqlHistory } = require('./sql-history-opt-in.cjs');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { startGateway } = require('./ssh-forward-fixture.cjs');
const { chooseDatabase } = require('./database-picker.cjs');
const { withSecondDesktopInstance } = require('./desktop-instance.cjs');
const { verifyRecordForm } = require('./record-form.cjs');
const { verifyTextTools } = require('./cell-editor.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const binary = process.env.STACKPORT_MYSQL_BIN;
const openssl = process.env.STACKPORT_TEST_OPENSSL || 'openssl';
const maria = process.env.STACKPORT_MYSQL_ENGINE === 'MariaDB';
const engine = maria ? 'MariaDB' : 'MySQL';
const secret = 'stackport-mysql-catalog-test';
const rootPassword = 'stackport-mariadb-root-test';
const binaryDir = path.dirname(binary);
const client = path.join(binaryDir, maria ? 'mariadb.exe' : 'mysql.exe');
assert.ok(path.isAbsolute(root) && path.isAbsolute(binary));

function run(file, args, options = {}) {
  return execFileSync(file, args, { cwd: root, windowsHide: true, encoding: 'utf8', stdio: 'pipe', timeout: 90_000, ...options });
}

async function availablePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function certificates() {
  const ca = path.join(root, 'ca.pem');
  const cert = path.join(root, 'server.pem');
  const key = path.join(root, 'server.key');
  const clientCertificate = path.join(root, 'client.pem');
  const clientKey = path.join(root, 'client.key');
  run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', 'ca.key', '-out', ca,
    '-subj', '/CN=StackPort MySQL Test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  run(openssl, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', 'server.csr', '-subj', '/CN=localhost']);
  fs.writeFileSync(path.join(root, 'server.ext'), 'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n');
  run(openssl, ['x509', '-req', '-in', 'server.csr', '-CA', ca, '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-out', cert, '-extfile', 'server.ext']);
  run(openssl, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', clientKey, '-out', 'client.csr', '-subj', '/CN=StackPort Test Client']);
  fs.writeFileSync(path.join(root, 'client.ext'), 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n');
  run(openssl, ['x509', '-req', '-in', 'client.csr', '-CA', ca, '-CAkey', 'ca.key', '-days', '2', '-out', clientCertificate, '-extfile', 'client.ext']);
  return { ca, cert, key, clientCertificate, clientKey };
}

function admin(port, sql) {
  return run(client, ['--no-defaults', '--protocol=TCP', '-h', '127.0.0.1', '-P', String(port), '-u', 'root',
    maria ? '--skip-ssl' : '--ssl-mode=DISABLED', '--batch', '--silent', '--skip-column-names'], {
    env: { ...process.env, MYSQL_PWD: maria ? rootPassword : '' }, input: sql, timeout: 10_000,
  });
}

async function stopServer(server, port) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const stopped = once(server, 'exit');
  try { admin(port, 'SHUTDOWN;'); } catch { server.kill(); }
  await Promise.race([stopped, delay(5000, undefined, { ref: false })]);
  if (server.exitCode === null && server.signalCode === null) {
    server.kill();
    await stopped;
  }
}

async function fixture() {
  const port = await availablePort();
  const tls = certificates();
  const base = path.dirname(binaryDir);
  const data = path.join(root, 'data');
  if (maria) run(path.join(binaryDir, 'mariadb-install-db.exe'), [`--datadir=${data}`, `--password=${rootPassword}`, `--port=${port}`]);
  else run(binary, ['--no-defaults', '--initialize-insecure', `--basedir=${base}`, `--datadir=${data}`]);
  const args = ['--no-defaults', `--basedir=${base}`, `--datadir=${data}`, '--bind-address=127.0.0.1', `--port=${port}`,
    `--ssl-ca=${tls.ca}`, `--ssl-cert=${tls.cert}`, `--ssl-key=${tls.key}`, `--log-error=${path.join(root, 'server.log')}`];
  if (!maria) args.push('--mysqlx=OFF', '--no-monitor');
  const server = spawn(binary, args, { cwd: root, windowsHide: true, stdio: 'ignore' });
  try {
    let connected = false;
    for (let attempt = 0; attempt < 80 && server.exitCode === null; attempt++) {
      try { connected = admin(port, 'SELECT 1;').trim() === '1'; } catch {}
      if (connected) break;
      await delay(250);
    }
    assert.ok(connected, 'The isolated ' + engine + ' server did not start.');
    admin(port, `SET NAMES utf8mb4;
      CREATE DATABASE visible_db CHARACTER SET utf8mb4;
      CREATE DATABASE hidden_db;
      CREATE DATABASE linked_db;
      CREATE TABLE hidden_db.hidden_table (id INT);
      CREATE TABLE hidden_db.hidden_parent (id INT PRIMARY KEY) ENGINE=InnoDB;
      CREATE TABLE linked_db.catalog_parent (tenant_id INT, part_id INT, PRIMARY KEY(part_id, tenant_id)) ENGINE=InnoDB;
      CREATE TABLE visible_db.\`orders\`\`daily\` (id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
        title VARCHAR(80), exact_value DECIMAL(30,6), payload VARBINARY(10), optional_text LONGTEXT, long_text LONGTEXT);
      INSERT INTO visible_db.\`orders\`\`daily\` VALUES
        (18446744073709551615, CONVERT(0xED959CEAB880 USING utf8mb4), 123456789012345678901234.567890,
         0x00ff21, NULL, REPEAT(CONVERT(0xEAB880 USING utf8mb4), 190));
      CREATE VIEW visible_db.order_view AS SELECT id, title FROM visible_db.\`orders\`\`daily\`;
      CREATE VIEW visible_db.private_definition_view AS SELECT id FROM visible_db.\`orders\`\`daily\`;
      CREATE TABLE visible_db.catalog_child (
        id INT PRIMARY KEY, parent_tenant INT, parent_part INT, supervisor_id INT, hidden_id INT,
        code VARCHAR(80) CHARACTER SET utf8mb4, amount INT NOT NULL DEFAULT 0,
        CONSTRAINT uq_tenant_code UNIQUE (parent_tenant, code),
        CONSTRAINT ck_catalog_amount CHECK (amount >= 0),
        CONSTRAINT fk_catalog_parent FOREIGN KEY (parent_part, parent_tenant)
          REFERENCES linked_db.catalog_parent(part_id, tenant_id) ON UPDATE CASCADE ON DELETE SET NULL,
        CONSTRAINT fk_catalog_self FOREIGN KEY (supervisor_id) REFERENCES visible_db.catalog_child(id),
        CONSTRAINT fk_catalog_hidden FOREIGN KEY (hidden_id) REFERENCES hidden_db.hidden_parent(id),
        INDEX idx_catalog_prefix (code(4) DESC, id) ${maria ? 'IGNORED' : 'INVISIBLE'}
      ) ENGINE=InnoDB;
      ${maria ? 'ALTER TABLE visible_db.catalog_child ADD COLUMN code_lower VARCHAR(80) AS (LOWER(code)) VIRTUAL, ADD INDEX idx_catalog_expression (code_lower);'
        : 'CREATE INDEX idx_catalog_expression ON visible_db.catalog_child ((LOWER(code)));'}
      CREATE INDEX idx_catalog_scan ON visible_db.catalog_child (amount DESC, id);
      CREATE TABLE visible_db.check_pages (
        id INT, ${Array.from({ length: 101 }, (_, i) => `CONSTRAINT chk_${String(i).padStart(3, '0')} CHECK (id <> ${i})`).join(',')}
      ) ENGINE=InnoDB;
      CREATE TABLE visible_db.sample_limit (number INT NOT NULL PRIMARY KEY);
      CREATE TABLE visible_db.diagram_metadata (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        category ENUM(${Array.from({ length: 20 }, (_, index) => `'category_${String(index).padStart(2, '0')}_option'`).join(',')}) NOT NULL DEFAULT 'category_00_option',
        title VARCHAR(40) NOT NULL DEFAULT 'O''Reilly' COMMENT '모델 기준값',
        digits VARCHAR(10) DEFAULT '0007',
        changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        computed_value INT AS (CHAR_LENGTH(title)) STORED
      ) ENGINE=InnoDB;
      INSERT INTO visible_db.sample_limit VALUES ${Array.from({ length: 65 }, (_, i) => `(${i})`).join(',')};
      CREATE TABLE visible_db.monitor_case (id INT PRIMARY KEY, watch_counter INT NOT NULL) ENGINE=InnoDB;
      INSERT INTO visible_db.monitor_case VALUES (1, 0);
      CREATE TABLE visible_db.grid_edit_records (
        tenant VARCHAR(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
        id BIGINT UNSIGNED, title VARCHAR(20) NOT NULL, quantity INT NOT NULL DEFAULT 7,
        note VARCHAR(20), payload BLOB, generated_value INT AS (quantity * 2) STORED,
        PRIMARY KEY (tenant, id), CHECK (quantity > 0)
      ) ENGINE=InnoDB;
      INSERT INTO visible_db.grid_edit_records(tenant, id, title, quantity, note, payload) VALUES
        ('native', 18446744073709551615, 'before-native', 9, 'old', REPEAT('a', 900)),
        ('native', 18446744073709551614, 'neighbor', 8, '', NULL), ('ui', 1, 'before-ui', 3, 'note-ui', NULL);
      CREATE TABLE visible_db.grid_edit_no_key (title VARCHAR(20)) ENGINE=InnoDB;
      INSERT INTO visible_db.grid_edit_no_key VALUES ('no key');
      CREATE TABLE visible_db.grid_edit_myisam (id INT PRIMARY KEY, title VARCHAR(20)) ENGINE=MyISAM;
      INSERT INTO visible_db.grid_edit_myisam VALUES (1, 'nontransactional');
      CREATE TABLE visible_db.grid_filter (
        id BIGINT UNSIGNED, part INT, \`tag\`\`text\` VARCHAR(60), amount DECIMAL(30,6),
        booked DATE, touched DATETIME(6), elapsed TIME(6), weight DOUBLE, ratio FLOAT, PRIMARY KEY (part, id)
      );
      INSERT INTO visible_db.grid_filter VALUES
        (18446744073709551615, 0, NULL, 123456789012345678901234.567890, '2024-02-29', '2024-02-29 12:30:00.125000', '-100:01:00.250000', 0.5, 0.1),
        (18446744073709551614, 1, '%_need''le', 123456789012345678901234.567891, '2024-03-01', '2024-03-01 07:00:00', '00:00:00', 10.25, 0.2),
        (1, 2, '%Xneed''le', 1.000001, '2024-03-02', '2024-03-02 00:00:00', '12:30:00', 2.5, 0.3);
      CREATE TABLE visible_db.wide_filter (
        id INT PRIMARY KEY, ${Array.from({ length: 128 }, (_, i) => `col_${i + 1} INT`).join(',')}
      );
      INSERT INTO visible_db.wide_filter(id, col_128) VALUES (1, 100), (2, 200);
      CREATE USER 'catalog_reader'@'%' IDENTIFIED BY '${secret}' REQUIRE SSL;
      CREATE USER 'column_reader'@'%' IDENTIFIED BY '${secret}' REQUIRE SSL;
      CREATE USER 'monitor_reader'@'%' IDENTIFIED BY '${secret}' REQUIRE SSL;
      CREATE USER 'certificate_reader'@'%' IDENTIFIED BY '${secret}' REQUIRE X509;
      CREATE DATABASE script_db CHARACTER SET utf8mb4;
      CREATE TABLE script_db.script_rows (id INT PRIMARY KEY) ENGINE=InnoDB;
      CREATE USER 'script_writer'@'%' IDENTIFIED BY '${secret}' REQUIRE SSL;
      GRANT SELECT, INSERT, CREATE ROUTINE, EXECUTE ON script_db.* TO 'script_writer'@'%';
      GRANT SELECT ON visible_db.* TO 'catalog_reader'@'%';
      GRANT SELECT (id) ON visible_db.catalog_child TO 'column_reader'@'%';
      GRANT UPDATE ON visible_db.grid_edit_records TO 'catalog_reader'@'%';
      GRANT SELECT ON visible_db.* TO 'monitor_reader'@'%';
      GRANT SELECT ON visible_db.* TO 'certificate_reader'@'%';
      GRANT PROCESS ON *.* TO 'monitor_reader'@'%';
      ${maria ? '' : `CREATE USER 'monitor_limited'@'%' IDENTIFIED BY '${secret}' REQUIRE SSL;
        GRANT SELECT, UPDATE ON visible_db.monitor_case TO 'monitor_limited'@'%';
        GRANT SELECT ON performance_schema.data_lock_waits TO 'monitor_reader'@'%';
        GRANT SELECT ON performance_schema.threads TO 'monitor_reader'@'%';
        GRANT SELECT ON performance_schema.data_lock_waits TO 'monitor_limited'@'%';
        GRANT SELECT ON performance_schema.threads TO 'monitor_limited'@'%';`}
      GRANT SELECT ON linked_db.catalog_parent TO 'catalog_reader'@'%';
      GRANT SHOW VIEW ON visible_db.order_view TO 'catalog_reader'@'%';
      ${maria ? `CREATE USER 'metadata_reader'@'%' IDENTIFIED BY '${secret}' REQUIRE SSL;
        GRANT SELECT, REFERENCES ON visible_db.catalog_child TO 'metadata_reader'@'%';
        GRANT SELECT ON linked_db.catalog_parent TO 'metadata_reader'@'%';` : ''}`);
    return { server, port, ...tls };
  } catch (cause) {
    await stopServer(server, port);
    throw cause;
  }
}

async function verifyCatalogPalette(page, workspace) {
  await workspace.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
  const search = palette.getByRole('combobox', { name: '명령 검색', exact: true });
  const find = palette.getByRole('button', { name: '연결에서 객체 검색', exact: true });
  await search.fill('catalog_parent');
  await palette.getByText(`${engine} 검증 · visible_db · PROD`, { exact: true }).waitFor();
  await find.click();
  await palette.getByRole('status').filter({ hasText: /^일치하는 테이블이나 뷰가 없습니다\.$/ }).waitFor();
  await search.fill('order');
  await find.press('Enter');
  await palette.getByRole('option', { name: /order_view.*visible_db.*뷰/ }).waitFor();
  await palette.getByRole('option', { name: /orders`daily.*visible_db.*테이블/ }).waitFor();
  await search.press('Enter');
  await palette.waitFor({ state: 'detached' });
  await workspace.getByRole('heading', { name: 'order_view', exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'order_view');
}

async function verifyQueryOperations(page, workspace, port) {
  const named = name => ({ name, exact: true });
  const toggle = workspace.getByRole('button', named('SQL 편집기'));
  const editor = workspace.getByRole('region', named('MySQL SQL 편집기'));
  const stop = editor.getByRole('button', named('실행 중단'));
  const status = page.locator('#workspace-status');
  const dialog = page.getByRole('dialog', named('작업 현황'));
  const rows = dialog.locator('div.operations-db-row');
  const processId = () => admin(port, `SELECT ID FROM information_schema.PROCESSLIST
    WHERE USER='catalog_reader' AND INFO LIKE '%operations_private_marker%';`).trim();

  async function inspect(expected) {
    await status.getByRole('button', named('작업 현황')).click();
    await rows.filter({ hasText: engine + ' 검증' }).filter({ hasText: expected }).waitFor();
    assert.equal(await rows.count(), 1);
    assert.match(await rows.innerText(), /MySQL · MariaDB/);
    if (expected === '연결됨') assert.doesNotMatch(await rows.innerText(), /쿼리 (실행|취소) 중/);
    const markup = await dialog.innerHTML();
    assert.ok(!/SLEEP\s*\(|operations_private_marker/i.test(markup) && !markup.includes(secret),
      'Operations must not expose SQL or credentials, including in tooltips.');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  }

  await toggle.click();
  await editor.getByRole('textbox', named('MySQL SQL 문장')).fill('SELECT SLEEP(15) AS operations_private_marker');
  await editor.getByRole('button', named('문장 실행')).click();
  await stop.waitFor();
  let id = processId();
  for (let attempt = 0; !id && attempt < 35; attempt++) {
    await delay(100);
    id = processId();
  }
  assert.match(id, /^\d+$/, 'Expected one active query on the temporary server.');
  await toggle.click();
  await editor.waitFor({ state: 'hidden' });
  await status.getByText('MySQL · MariaDB 쿼리 실행 중', { exact: true }).waitFor();
  await inspect('쿼리 실행 중');
  assert.equal(processId(), id, 'Closing Operations must leave the background query running.');

  await toggle.click();
  await stop.click();
  await editor.getByRole('alert').filter({ hasText: 'MySQL 요청을 중단했습니다.' }).waitFor();
  await stop.waitFor({ state: 'detached' });
  await inspect('연결됨');
  assert.doesNotMatch(await status.textContent(), /쿼리 (실행|취소) 중/);
  await workspace.getByRole('button', named('MySQL 연결 끊기')).click();
}

async function verify(page, server, scope = 'full') {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.setDefaultTimeout(15_000);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: engine + ' 실제 서버 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, 'MySQL · MariaDB');
  const create = page.getByRole('dialog', { name: 'MySQL 계열 연결 추가', exact: true });
  await create.getByLabel('연결 이름').fill(engine + ' 검증');
  await create.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await create.getByLabel('포트').fill(String(server.port));
  await create.getByLabel('사용자 이름').fill('catalog_reader');
  await create.getByLabel('시작 데이터베이스 (선택)').fill('visible_db');
  await create.getByLabel('환경').selectOption('PROD');
  await create.getByLabel('CA 인증서 경로 (선택)').fill(server.ca);
  await create.getByRole('button', { name: '저장', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  const workspace = page.getByRole('region', { name: 'MySQL 작업 공간', exact: true });
  await workspace.getByRole('heading', { name: new RegExp(engine + ' 검증') }).waitFor();
  async function connectWorkspace(open = () => workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click()) {
    await open();
    const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
    const connect = login.getByRole('button', { name: '연결', exact: true });
    assert.equal(await connect.isDisabled(), true);
    await login.getByLabel('MySQL 암호').fill(secret);
    await login.getByLabel('운영 환경 확인').fill('PROD');
    await connect.click();
    await login.waitFor({ state: 'detached' });
  }
  if (scope === 'operations') {
    await connectWorkspace();
    await verifyQueryOperations(page, workspace, server.port);
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'monitor-actions') {
    const [profile] = await command('list_mysql_profiles', { projectId: project.id });
    await require('./mysql-monitor-action.cjs').verifyMysqlMonitorActions(page, workspace, command, {
      profile, server, maria, client, secret, engine, root, connectWorkspace, admin: sql => admin(server.port, sql),
    });
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'capabilities') {
    const [profile] = await command('list_mysql_profiles', { projectId: project.id });
    await verifyPlanCapabilities(page, workspace, command, profile, server.port, connectWorkspace);
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'model-create') {
    const [profile] = await command('list_mysql_profiles', { projectId: project.id });
    await verifyModelTableCreation(page, command, project.id, profile, server, connectWorkspace);
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'diagram') {
    const [profile] = await command('list_mysql_profiles', { projectId: project.id });
    const session = await command('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
    try { await verifyDiagramCatalog(command, session.id); }
    finally { await command('close_mysql', { id: session.id }); }
    if (maria) {
      const metadata = await command('create_mysql_profile', { projectId: project.id, input: {
        ...profile.settings, name: '참조 규칙 권한 검증', username: 'metadata_reader',
      } });
      const authorized = await command('open_mysql', { profileId: metadata.id, revision: metadata.revision, password: secret, confirmation: 'PROD' });
      try {
        const tables = await command('mysql_schema_diagram', { id: authorized.id, database: 'visible_db' });
        const key = tables.find(table => table.object.name === 'catalog_child').foreign_keys.find(key => key.name === 'fk_catalog_parent');
        assert.deepEqual([key.on_update, key.on_delete], ['CASCADE', 'SET NULL']);
      } finally { await command('close_mysql', { id: authorized.id }); }
    }
    await verifyRestrictedModelChanges(command, project.id, profile);
    await connectWorkspace();
    await verifySchemaDictionary(page, workspace, server.port);
    await verifyDiagramControls(page, workspace);
    await verifyDiagramModelImport(page, workspace, command, project.id, server);
    await verifyPartialModelSync(command, project.id, profile, server.port);
    await verifyConvertedModelDdl(command, server.port);
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'palette') {
    const [targetProfile] = await command('list_mysql_profiles', { projectId: project.id });
    await assert.rejects(command('set_workspace_favorite', { projectId: project.id, scope: 'personal', present: true, sessionId: null,
      target: { kind: 'mysql_object', profile_id: targetProfile.id, schema_name: 'visible_db', object_name: 'order_view' } }), /연결한 뒤/);
    const session = await command('open_mysql', { profileId: targetProfile.id, revision: targetProfile.revision, password: secret, confirmation: 'PROD' });
    try {
      const resolve = (database, name, profileId = targetProfile.id) => command('resolve_mysql_catalog_object', { id: session.id, profileId, database, name });
      await assert.rejects(resolve('visible_db', 'ORDER_VIEW'), /찾을 수 없거나/);
      await assert.rejects(resolve('hidden_db', 'hidden_table'), /권한|찾을 수 없거나/);
      await assert.rejects(resolve('visible_db', 'order_view', randomUUID()), /연결을 다시 확인/);
    } finally { await command('close_mysql', { id: session.id }); }
    await connectWorkspace();
    await verifyCatalogPalette(page, workspace);
    await require('./network-object-favorite.cjs').verifyNetworkObjectFavorite(page, {
      workspace, object: 'order_view', qualified: 'visible_db.order_view', disconnect: 'MySQL 연결 끊기',
      loginTitle: 'MySQL 계열 연결', connect: connectWorkspace,
    });
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'search') {
    await connectWorkspace();
    await verifyDataSearch(page, workspace, command, project.id, server.port);
    await verifyObjectSearch(page, workspace, server.port);
    assert.deepEqual(errors, []);
    return;
  }
  if (scope === 'fk') {
    const [profile] = await command('list_mysql_profiles', { projectId: project.id });
    await verifyForeignKeyPicker(page, workspace, command, profile, server.port);
    await verifyMysqlRelations(page, workspace, command, project.id, profile, server.port, connectWorkspace);
    assert.deepEqual(errors, []);
    return;
  }

  const [profile] = await command('list_mysql_profiles', { projectId: project.id });
  assert.doesNotMatch(JSON.stringify(profile), new RegExp(secret));
  const alternate = (name, changes) => command('create_mysql_profile', { projectId: project.id, input: { ...profile.settings, name, ...changes } });
  const open = (item, password = secret, confirmation = 'PROD') => command('open_mysql', { profileId: item.id, revision: item.revision, password, confirmation });
  await assert.rejects(open(profile, secret, ''), /PROD/);
  await assert.rejects(open(profile, 'bad-catalog-password'), /사용자 이름과 암호/);
  await assert.rejects(open(await alternate('호스트 이름 불일치', { host: '127.0.0.1' })), /TLS 인증서/);
  await assert.rejects(open(await alternate('잘못된 CA', { ca_path: null })), /TLS 인증서/);
  const session = await open(profile);
  assert.equal(session.engine, engine);
  assert.equal(session.database, 'visible_db');
  const id = session.id;
  await verifyGridWrites(command, id, profile, server.port);
  const writer = await open(await alternate('스크립트 실행 권한', { username: 'script_writer', database: 'script_db' }));
  try { await verifyScript(command, writer.id, id, server.port); }
  finally { await command('close_mysql', { id: writer.id }); }
  await verifyPlans(command, id);
  const schemas = await command('mysql_databases', { id, search: '', page: 0 });
  assert.ok(schemas.items.includes('visible_db'));
  assert.ok(!schemas.items.includes('hidden_db'));
  const objects = await command('mysql_objects', { id, database: 'visible_db', search: 'order', page: 0 });
  assert.deepEqual(objects.items.map(item => [item.name, item.kind]), [['order_view', 'VIEW'], ['orders`daily', 'BASE TABLE']]);
  const read = (database, table, includeRows) => command('mysql_table', { id, database, table, includeRows });
  const structure = await read('visible_db', 'orders`daily', false);
  assert.equal(structure.columns[0].key, 'PRI');
  assert.deepEqual(structure.rows, []);
  const sample = await read('visible_db', 'orders`daily', true);
  const [row] = sample.rows;
  assert.deepEqual(row.slice(0, 5).map(cell => cell && [cell.text, cell.encoding]), [
    ['18446744073709551615', 'utf8'], ['한글', 'utf8'], ['123456789012345678901234.567890', 'utf8'], ['00ff21', 'hex'], null,
  ]);
  assert.deepEqual(row[5], { text: '글'.repeat(170), encoding: 'utf8', bytes: 570, truncated: true });
  assert.equal((await read('visible_db', 'order_view', true)).rows[0][1].text, '한글');
  const capped = await read('visible_db', 'sample_limit', true);
  assert.equal(capped.rows.length, 50);
  assert.equal(capped.more_rows, true);
  await assert.rejects(read('hidden_db', 'hidden_table', true), /권한/);
  await verifyStructure(command, id);
  await verifyDiagramCatalog(command, id);
  if (maria) {
    const metadata = await open(await alternate('제약조건 메타데이터 권한', { username: 'metadata_reader' }));
    const rules = await command('mysql_structure', { id: metadata.id, database: 'visible_db', table: 'catalog_child', section: 'constraints', page: 0 });
    const foreign = rules.items.find(item => item.name === 'fk_catalog_parent');
    assert.deepEqual([foreign?.on_update, foreign?.on_delete], ['CASCADE', 'SET NULL']);
    assert.equal(rules.items.filter(item => item.name === 'fk_catalog_parent').length, 1);
    const incoming = await command('mysql_structure', { id: metadata.id, database: 'linked_db', table: 'catalog_parent', section: 'references', page: 0 });
    assert.deepEqual([incoming.items[0].on_update, incoming.items[0].on_delete], ['CASCADE', 'SET NULL']);
    await command('close_mysql', { id: metadata.id });
  }
  await verifyMonitor(command, id, async user => open(await alternate(user, { username: user })), server);
  await verifyDataGrid(command, id, profile);
  await verifyExports(command, id, profile);
  await verifySql(command, id, server.port);
  await command('close_mysql', { id });
  await assert.rejects(command('mysql_databases', { id, search: '', page: 0 }), /연결이 닫혔습니다/);

  await connectWorkspace();
  await verifyCatalogPalette(page, workspace);
  const list = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰', exact: true });
  await list.getByRole('button', { name: /orders`daily/ }).click();
  await workspace.getByRole('table', { name: 'MySQL 열 구조', exact: true }).getByText('PRI', { exact: true }).waitFor();
  await workspace.getByRole('button', { name: '데이터 미리보기', exact: true }).click();
  const grid = workspace.getByRole('table', { name: 'MySQL 데이터 미리보기', exact: true });
  await grid.getByText('한글', { exact: true }).waitFor();
  await grid.getByText('00ff21', { exact: true }).waitFor();
  await grid.getByText('NULL', { exact: true }).waitFor();
  await verifyStructureControls(page, workspace, list);
  await verifyDiagramControls(page, workspace);
  await verifyMonitorControls(page, workspace);
  await verifySqlEditor(page, workspace);
  await verifyGridControls(page, workspace, list);
  await workspace.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
  await grid.waitFor({ state: 'detached' });
  await verifyGridWriteControls(page, workspace, server.port);
  await verifyForeignKeyPicker(page, workspace, command, profile, server.port);
  await verifyTunnel(page, command, workspace, project, profile, server, alternate);
  await verifyClientIdentity(page, command, project, server, alternate);
  assert.deepEqual(errors, []);
}

async function verifyDiagramCatalog(command, id) {
  const read = database => command('mysql_schema_diagram', { id, database });
  const tables = await read('visible_db');
  const table = name => tables.find(item => item.object.name === name);
  assert.ok(tables.every(item => !item.object.kind.endsWith('VIEW') && item.schema !== 'hidden_db'));
  assert.equal(table('orders`daily').name, '`visible_db`.`orders``daily`');
  assert.match(table('orders`daily').columns[0].declared_type, /^bigint(?:\(20\))? unsigned$/i);
  const parent = table('catalog_parent');
  assert.equal(parent.schema, 'linked_db');
  assert.deepEqual(parent.columns.map(column => [column.name, column.primary_key_position]), [['tenant_id', 2], ['part_id', 1]]);
  const child = table('catalog_child');
  const composite = child.foreign_keys.filter(key => key.name === 'fk_catalog_parent');
  assert.deepEqual(composite.map(key => [key.sequence, key.from_column, key.to_column]), [
    [0, 'parent_part', 'part_id'], [1, 'parent_tenant', 'tenant_id'],
  ]);
  assert.equal(new Set(composite.map(key => key.id)).size, 1);
  assert.deepEqual([composite[0].on_update, composite[0].on_delete], maria ? ['', ''] : ['CASCADE', 'SET NULL']);
  const self = child.foreign_keys.find(key => key.name === 'fk_catalog_self');
  assert.equal(self.target_table, child.name);
  assert.notEqual(self.id, composite[0].id);
  assert.equal(child.foreign_keys.find(key => key.name === 'fk_catalog_hidden').target_table, '`hidden_db`.`hidden_parent`');
  assert.deepEqual(await read('hidden_db'), []);
  const linked = await read('linked_db');
  assert.deepEqual(linked.map(item => item.name), [parent.name, child.name]);
  assert.deepEqual(linked[1].foreign_keys.map(key => key.target_table), [parent.name, parent.name]);
}

async function verifyDataSearch(page, workspace, command, projectId, port) {
  admin(port, `SET NAMES utf8mb4;
    INSERT INTO hidden_db.hidden_table VALUES (874241);
    INSERT INTO linked_db.catalog_parent VALUES (874241, 3);
    CREATE TABLE visible_db.value_probe (
      id INT PRIMARY KEY, note LONGTEXT, payload VARBINARY(60), document JSON,
      generated_copy VARCHAR(40) AS (CONCAT('generated-probe-', id)) STORED
    ) ENGINE=InnoDB;
    INSERT INTO visible_db.value_probe(id,note,payload) VALUES
      (1, CONCAT(REPEAT(CONVERT(0xEAB880 USING utf8mb4), 1500), 'Finish%_A'), 'binary-probe'),
      (2, 'Finish%_A ', NULL), (3, 'finish%_a', NULL), (4, 'FinishXYA', NULL),
      ${Array.from({ length: 201 }, (_, i) => `(${i + 5}, 'repeated-probe', NULL)`).join(',')};
    UPDATE visible_db.value_probe SET document=JSON_OBJECT('field','json-only-probe') WHERE id=3;
  `);
  const [profile] = await command('list_mysql_profiles', { projectId });
  const session = await command('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  const search = (term, scope = {}) => command('search_mysql_values', {
    id: session.id, request: randomUUID(),
    input: { schema: null, table: '', column: '', case_sensitive: false, whole: false, term, ...scope },
  });
  try {
    await assert.rejects(search(''), /128/);
    await assert.rejects(search('x', { schema: 'MySQL' }), /시스템/);
    assert.deepEqual((await search('874241', { schema: 'hidden_db' })).hits, []);
    const accessible = await search('874241', { whole: true });
    assert.deepEqual(accessible.hits.map(hit => [hit.schema, hit.table]), [['linked_db', 'catalog_parent']]);
    const quoted = await search('한글', { schema: 'visible_db', column: 'TIT', whole: true });
    assert.deepEqual(quoted.hits.map(hit => [hit.table, hit.kind, hit.keys[0]?.value]),
      [['orders`daily', 'BASE TABLE', '18446744073709551615']]);
    const probe = { schema: 'visible_db', table: 'E_PROBE' };
    const long = await search('Finish%_A', probe);
    assert.equal(long.hits.length, 3);
    assert.ok(long.skipped_columns >= 2, 'Binary and generated columns must be excluded');
    const tail = long.hits.find(hit => hit.keys[0]?.value === '1');
    assert.ok(tail?.excerpt.endsWith('Finish%_A') && [...tail.excerpt].length <= 180);
    assert.equal((await search('Finish%_A', { ...probe, case_sensitive: true })).hits.length, 2);
    const whole = await search('Finish%_A', { ...probe, whole: true });
    assert.deepEqual(whole.hits.map(hit => hit.excerpt), ['finish%_a']);
    assert.deepEqual((await search('Finish%_A', { ...probe, whole: true, case_sensitive: true })).hits, []);
    assert.deepEqual((await search('binary-probe', probe)).hits, []);
    assert.deepEqual((await search('generated-probe-', probe)).hits, []);
    assert.deepEqual((await search('json-only-probe', probe)).hits.map(hit => [hit.column, hit.keys[0]?.value]), [['document', '3']]);
    const capped = await search('repeated-probe', probe);
    assert.equal(capped.hits.length, 200);
    assert.equal(capped.truncated, true);
    const literal = await search("%_need'le", { table: 'grid_filter', column: 'g`t', case_sensitive: true, whole: true });
    assert.equal(literal.hits.length, 1);
    assert.deepEqual(literal.hits[0].keys.map(key => [key.column, key.value]),
      [['part', '1'], ['id', '18446744073709551614']]);
  } finally { await command('close_mysql', { id: session.id }); }

  const open = workspace.getByRole('button', { name: '데이터 검색', exact: true });
  const dialog = page.getByRole('dialog', { name: '데이터 검색', exact: true });
  const field = name => dialog.getByLabel(name, { exact: true });
  const rows = dialog.getByRole('table', { name: '일치하는 셀', exact: true }).locator('tbody tr');
  const submit = dialog.getByRole('button', { name: '검색', exact: true });
  const grid = workspace.getByRole('table', { name: 'MySQL 데이터 미리보기', exact: true });
  await open.click();
  assert.equal(await field('검색 범위').inputValue(), 'visible_db');
  await field('찾을 값').fill('874241');
  await submit.click();
  await dialog.getByRole('status').filter({ hasText: '일치하는 셀이 없습니다' }).waitFor();
  await field('검색 범위').selectOption('');
  await submit.click();
  await rows.getByText('catalog_parent', { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await field('검색 범위').selectOption('visible_db');
  await field('테이블 이름').fill('grid_filter');
  await field('열 이름').fill('tag`text');
  await field('찾을 값').fill("%_need'le");
  await field('대소문자 구분').check();
  await field('셀 전체 일치').check();
  await submit.click();
  await rows.getByText('id = 18446744073709551614', { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await rows.getByRole('button', { name: '행 열기', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await grid.getByText("%_need'le", { exact: true }).waitFor();
  assert.equal(await grid.locator('tbody tr').count(), 1);
  await open.click();
  await field('테이블 이름').fill('grid_edit_no_key');
  await field('찾을 값').fill('no key');
  await submit.click();
  await rows.getByRole('button', { name: '테이블 열기', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await grid.getByText('no key', { exact: true }).waitFor();
}

async function verifyObjectSearch(page, workspace, port) {
  admin(port, `SET NAMES utf8mb4;
    ALTER TABLE visible_db.catalog_child COMMENT '검색 검증 100%_완료';
    ALTER TABLE visible_db.sample_limit COMMENT '검색 검증 100XX완료';
    ${Array.from({ length: 101 }, (_, i) =>
      `CREATE TABLE visible_db.search_page_${String(i).padStart(3, '0')} (id INT);`).join('\n')}`);
  const trigger = workspace.getByRole('button', { name: '객체 검색', exact: true });
  const dialog = page.getByRole('dialog', { name: `${engine} 객체 검색`, exact: true });
  const scope = dialog.getByLabel('검색 범위');
  const field = dialog.getByLabel('검색 기준');
  const kind = dialog.getByLabel('객체 종류');
  const term = dialog.getByRole('searchbox', { name: '검색어', exact: true });
  const list = dialog.getByRole('list', { name: '일치하는 객체', exact: true });
  const search = async (text, criterion = 'name') => {
    await field.selectOption(criterion);
    await term.fill(text);
    await dialog.getByRole('button', { name: '검색', exact: true }).click();
  };
  const result = name => list.getByRole('button', { name: `${name} ${name.endsWith('_view') ? '뷰' : '테이블'}`, exact: true });
  const empty = dialog.getByText('검색 조건에 맞는 객체가 없습니다.', { exact: true });
  const detail = workspace.getByRole('region', { name: 'MySQL 객체 상세', exact: true });

  await trigger.click();
  assert.equal(await term.evaluate(input => input === document.activeElement), true);
  await scope.selectOption('visible_db');
  await search('catalog_parent');
  await empty.waitFor();
  await scope.selectOption('');
  await search('catalog_parent');
  await result('linked_db.catalog_parent').click();
  await detail.getByRole('button', { name: '데이터 미리보기', pressed: true }).waitFor();
  assert.equal(await detail.getByRole('heading', { name: 'catalog_parent', exact: true }).evaluate(
    heading => heading === document.activeElement), true);

  await trigger.click();
  await search('parent_tenant', 'column');
  await result('visible_db.catalog_child').click();
  await detail.getByRole('table', { name: 'MySQL 열 구조' }).getByText('parent_tenant', { exact: true }).waitFor();

  await trigger.click();
  await search('모델 기준값', 'comment');
  await result('visible_db.diagram_metadata').waitFor();
  await search('100%_완료', 'comment');
  await result('visible_db.catalog_child').waitFor();
  assert.equal(await list.getByRole('button').count(), 1);
  await search('hidden_table');
  await empty.waitFor();
  await kind.selectOption('table');
  await search('order_view');
  await empty.waitFor();
  await search('daily', 'definition');
  await result('visible_db.order_view').waitFor();
  assert.equal(await list.getByRole('button').count(), 1);
  await result('visible_db.order_view').click();
  await detail.getByRole('button', { name: '생성 SQL', exact: true, pressed: true }).waitFor();

  await trigger.click();
  await search('search_page_');
  await result('visible_db.search_page_099').waitFor();
  assert.equal(await list.getByRole('button').count(), 100);
  await dialog.getByRole('button', { name: '다음 검색 결과 페이지' }).click();
  await result('visible_db.search_page_100').waitFor();
  assert.equal(await list.getByRole('button').count(), 1);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await trigger.evaluate(button => button === document.activeElement), true);
}

async function verifySchemaDictionary(page, workspace, port) {
  admin(port, "SET NAMES utf8mb4; ALTER TABLE visible_db.diagram_metadata COMMENT = '=계정 <script>fixture</script>'; ");
  const objects = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰', exact: true });
  await objects.getByRole('button', { name: /^diagram_metadata/ }).click();
  await objects.getByRole('button', { name: '데이터 사전', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `${engine} 데이터 사전`, exact: true });
  const document = dialog.frameLocator('iframe[title="데이터 사전 문서"]');
  const scope = dialog.getByRole('combobox', { name: '문서 범위', exact: true });
  const format = dialog.getByRole('combobox', { name: '파일 형식', exact: true });
  const destination = dialog.getByRole('textbox', { name: '새 파일 경로', exact: true });
  const save = dialog.getByRole('button', { name: '새 파일에 저장', exact: true });
  await document.getByRole('heading', { name: '테이블 visible_db.diagram_metadata', exact: true }).waitFor();
  await document.getByText('모델 기준값', { exact: true }).waitFor();
  await document.getByText('=계정 <script>fixture</script>', { exact: true }).waitFor();
  assert.equal(await document.locator('script').count(), 0);
  assert.equal(await scope.inputValue(), 'selected');
  const blocked = path.join(root, 'dictionary-stale.csv');
  await format.selectOption('csv');
  await destination.fill(blocked);
  admin(port, "SET NAMES utf8mb4; ALTER TABLE visible_db.diagram_metadata COMMENT = '=재검토 <script>fixture</script>'; ");
  await save.click();
  await dialog.getByRole('alert').getByText(/구조가 달라졌습니다/).waitFor();
  assert.equal(fs.existsSync(blocked), false);
  await dialog.getByRole('button', { name: '미리보기 새로고침', exact: true }).click();
  await document.getByText('=재검토 <script>fixture</script>', { exact: true }).waitFor();
  await save.click();
  await dialog.getByText('데이터 사전을 저장했습니다.', { exact: true }).waitFor();
  const csv = fs.readFileSync(blocked, 'utf8');
  assert.match(csv, /"'=재검토 <script>fixture<\/script>"/);
  assert.match(csv, /모델 기준값/);
  assert.doesNotMatch(csv, /before-native|catalog_child/);

  await scope.selectOption('all');
  await document.getByRole('heading', { name: '뷰 visible_db.order_view', exact: true }).waitFor();
  await document.getByRole('row', { name: /^외래 키 fk_catalog_parent / }).waitFor();
  await document.getByText('idx_catalog_expression', { exact: true }).waitFor();
  await document.getByText('chk_100', { exact: true }).waitFor();
  assert.equal(await document.getByRole('heading', { name: /linked_db\.catalog_parent/ }).count(), 0);
  assert.equal(await document.getByText('before-native', { exact: true }).count(), 0);
  if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
    await dialog.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-schema-dictionary.png`) });
  }
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function verifyDiagramControls(page, workspace) {
  const objects = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰', exact: true });
  const launch = objects.getByRole('button', { name: '관계도', exact: true });
  const diagram = page.getByRole('dialog', { name: `${engine} 관계도`, exact: true });
  const index = diagram.getByRole('complementary', { name: '관계도 테이블 목록', exact: true });
  const links = diagram.getByRole('region', { name: '선택한 테이블의 외래 키', exact: true });
  await objects.getByRole('button', { name: /orders`daily/ }).click();
  await launch.click();
  const escaped = index.getByRole('button', { name: 'visible_db.orders`daily', exact: true, pressed: true });
  await escaped.waitFor();
  assert.equal(await index.getByRole('button', { name: /\.order_view$|hidden_parent/ }).count(), 0);
  const child = index.getByRole('button', { name: 'visible_db.catalog_child', exact: true });
  await child.click();
  await links.getByRole('heading', { name: '외래 키 3개', exact: true }).waitFor();
  const composite = links.locator('details').filter({ has: page.locator('summary').filter({ hasText: 'linked_db.catalog_parent' }) });
  await composite.locator('summary').click();
  await composite.getByText('parent_part → part_id', { exact: true }).waitFor();
  await composite.getByText('parent_tenant → tenant_id', { exact: true }).waitFor();
  await composite.getByText(maria ? '삭제 확인 필요 · 수정 확인 필요' : '삭제 SET NULL · 수정 CASCADE', { exact: true }).waitFor();

  await diagram.getByRole('button', { name: '스키마 분석', exact: true }).click();
  const analysis = page.getByRole('dialog', { name: '스키마 분석', exact: true });
  await analysis.getByText('참조 대상 테이블을 확인할 수 없음', { exact: true }).waitFor();
  await analysis.getByRole('button', { name: 'visible_db.catalog_child 관계도에서 보기', exact: true }).click();
  await analysis.waitFor({ state: 'hidden' });
  await diagram.getByRole('button', { name: '관계도 내보내기', exact: true }).click();
  const output = page.getByRole('dialog', { name: '관계도 내보내기', exact: true });
  await output.getByLabel('관계도 범위', { exact: true }).selectOption('selected');
  const destination = path.join(root, `${engine}-catalog-diagram.svg`);
  await output.getByLabel('새 파일 경로', { exact: true }).fill(destination);
  await output.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
  await output.getByText('관계도를 저장했습니다.', { exact: true }).waitFor();
  const svg = fs.readFileSync(destination, 'utf8');
  assert.match(svg, /fk_catalog_parent/);
  assert.match(svg, /parent_part → part_id, parent_tenant → tenant_id/);
  assert.doesNotMatch(svg, /orders/);
  await output.getByRole('button', { name: '닫기', exact: true }).click();
  const parent = index.getByRole('button', { name: 'linked_db.catalog_parent', exact: true });
  await parent.click();
  await links.getByRole('heading', { name: '외래 키 1개', exact: true }).waitFor();
  if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
    const title = await diagram.getByRole('heading', { level: 2 }).boundingBox();
    if (title) await page.mouse.move(title.x, title.y);
    await diagram.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-diagram.png`) });
  }
  await diagram.getByRole('button', { name: '테이블 열기', exact: true }).click();
  await diagram.waitFor({ state: 'hidden' });
  const opened = workspace.getByRole('heading', { name: 'catalog_parent', exact: true });
  await opened.waitFor();
  assert.equal(await opened.evaluate(heading => heading === document.activeElement), true);
  await workspace.getByRole('region', { name: 'MySQL 데이터베이스 목록' }).getByRole('button', { name: 'visible_db', exact: true }).click();
}

async function verifyDiagramModelImport(page, workspace, command, projectId, server) {
  const objects = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰', exact: true });
  await objects.getByRole('button', { name: '관계도', exact: true }).click();
  const diagram = page.getByRole('dialog', { name: `${engine} 관계도`, exact: true });
  const filter = diagram.getByRole('textbox', { name: '관계도 테이블 검색', exact: true });
  await filter.fill('catalog_');
  await diagram.getByRole('button', { name: '모델로 가져오기', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
  await picker.getByText('테이블 2개 · 관계 2개', { exact: true }).waitFor();
  assert.equal(await picker.getByRole('checkbox', { name: 'visible_db.diagram_metadata', exact: true }).isChecked(), false);
  await picker.getByRole('checkbox', { name: 'visible_db.diagram_metadata', exact: true }).check();
  await picker.getByText('테이블 3개 · 관계 2개', { exact: true }).waitFor();
  const unmodeledColumns = maria ? 3 : 2;
  await picker.getByText(`열 ${unmodeledColumns}개의 생성식, 자동 갱신 또는 숨김 옵션 제외`, { exact: true }).waitFor();
  await picker.getByText('참조 대상을 확인할 수 없는 관계 1개 제외', { exact: true }).waitFor();
  await picker.getByText(/모델에서 표현할 수 없는 인덱스 .*개 제외/).waitFor();
  const name = `${engine} 가져온 관계 모델`;
  await picker.getByLabel('모델 이름', { exact: true }).fill(name);
  if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
    await picker.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-model-import.png`) });
  }
  await picker.getByRole('button', { name: '모델 만들기', exact: true }).click();
  const editor = page.getByRole('region', { name: '모델 문서 편집', exact: true });
  await editor.waitFor();
  const models = await command('list_schema_models', { projectId });
  const id = models.find(item => item.name === name).id;
  const saved = await command('open_schema_model', { projectId, id });
  const model = saved.document;
  assert.equal(model.engine, maria ? 'maria_db' : 'mysql');
  assert.equal(model.kind, 'physical');
  assert.deepEqual(model.entities.map(table => table.schema).sort(), ['linked_db', 'visible_db', 'visible_db']);
  const metadata = model.entities.find(table => table.name === 'diagram_metadata');
  const col = name => metadata.columns.find(column => column.name === name);
  assert.equal(col('id').identity, 'by_default');
  assert.ok(col('category').data_type.length > 256);
  assert.match(col('category').data_type, /category_19_option/);
  assert.equal(col('category').default_sql, "'category_00_option'");
  assert.match(col('title').default_sql, /^'O(?:''|\\')Reilly'$/);
  assert.equal(col('title').comment, '모델 기준값');
  assert.equal(col('digits').default_sql, "'0007'");
  assert.match(col('changed_at').default_sql, /^current_timestamp(?:\(\))?$/i);
  const child = model.entities.find(table => table.name === 'catalog_child');
  const scan = child.indexes.find(index => index.name === 'idx_catalog_scan');
  assert.deepEqual(scan.columns.map(part => [child.columns.find(column => column.id === part.column).name, !!part.descending]), [['amount', true], ['id', false]]);
  assert.equal(child.indexes.some(index => ['idx_catalog_expression', 'idx_catalog_prefix'].includes(index.name)), false);
  const parent = model.entities.find(table => table.name === 'catalog_parent');
  assert.deepEqual(parent.columns.map(column => [column.name, column.primary_key_position]), [['tenant_id', 2], ['part_id', 1]]);
  const relation = model.relationships.find(item => item.name === 'fk_catalog_parent');
  assert.deepEqual([relation.source, relation.target], [child.id, parent.id]);
  assert.deepEqual(relation.fields.map(pair => [child.columns.find(column => column.id === pair.source).name,
    parent.columns.find(column => column.id === pair.target).name]), [['parent_part', 'part_id'], ['parent_tenant', 'tenant_id']]);
  assert.equal(model.relationships.find(item => item.name === 'fk_catalog_self').target, child.id);

  await editor.getByLabel('편집할 엔터티', { exact: true }).selectOption(metadata.id);
  const inspector = editor.getByRole('region', { name: '엔터티 속성', exact: true });
  assert.equal(await inspector.getByLabel('데이터베이스', { exact: true }).inputValue(), 'visible_db');
  await inspector.getByLabel('엔터티 이름', { exact: true }).fill('diagram_metadata_review');
  const comment = "모델 주석 \\ 공유 '인용'";
  const titleIndex = metadata.columns.findIndex(column => column.name === 'title');
  const titleField = inspector.getByRole('group', { name: `속성 ${titleIndex + 1}`, exact: true });
  assert.equal(await titleField.getByLabel('속성 이름', { exact: true }).inputValue(), 'title');
  await titleField.getByLabel(/^열 주석/).fill(comment);
  await editor.getByRole('button', { name: '새 버전 저장', exact: true }).click();
  await editor.getByText('버전 2 저장 완료', { exact: true }).waitFor();
  const updated = (await command('open_schema_model', { projectId, id })).document;
  assert.deepEqual(updated.entities.find(entity => entity.id === metadata.id), { ...metadata, name: 'diagram_metadata_review',
    columns: metadata.columns.map(column => column.name === 'title' ? { ...column, comment } : column) });
  assert.deepEqual(updated.relationships, model.relationships);
  await verifyGeneratedModelDdl(page, editor, server.port, comment);
  await verifyLiveModelComparison(page, editor, updated, server.port);
}

async function verifyGeneratedModelDdl(page, editor, port, comment) {
  await editor.getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
  await preview.getByText('데이터베이스 준비 2개 · 테이블 생성 3개 · 외래 키 2개', { exact: true }).waitFor();
  await preview.getByText('외래 키 의존 관계', { exact: true }).click();
  await preview.getByText('`linked_db`.`catalog_parent`', { exact: true }).waitFor();
  await preview.getByText('데이터베이스·테이블 생성과 외래 키 추가는 각각 반영됩니다.', { exact: false }).waitFor();
  if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
    await preview.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-model-ddl.png`) });
  }
  await preview.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
  const save = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
  const destination = path.join(root, `${engine}-generated-model.sql`);
  await save.getByLabel('새 SQL 파일 경로', { exact: true }).fill(destination);
  await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
  await save.waitFor({ state: 'hidden' });
  const exported = fs.readFileSync(destination, 'utf8');
  assert.doesNotMatch(exported, /\b(?:BEGIN|COMMIT|FOREIGN_KEY_CHECKS)\b/i);
  assert.ok(exported.lastIndexOf('CREATE TABLE') < exported.indexOf('ALTER TABLE'));
  const replay = exported.replaceAll('`linked_db`', '`model_replay_linked`').replaceAll('`visible_db`', '`model_replay_visible`');
  const rows = admin(port, `SET NAMES utf8mb4;
    SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES');
    SET @expected_mode = @@SESSION.sql_mode;
    ${replay}
    SELECT @@SESSION.sql_mode = @expected_mode;
    INSERT INTO model_replay_visible.diagram_metadata_review(id) VALUES (1);
    SELECT title, digits, category, changed_at IS NOT NULL FROM model_replay_visible.diagram_metadata_review;
    SELECT HEX(COLUMN_COMMENT) FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = 'model_replay_visible' AND TABLE_NAME = 'diagram_metadata_review' AND COLUMN_NAME = 'title';
    SELECT COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = 'model_replay_visible' AND TABLE_NAME = 'catalog_child' AND CONSTRAINT_NAME = 'fk_catalog_parent'
      ORDER BY ORDINAL_POSITION;
    SELECT REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = 'model_replay_visible' AND TABLE_NAME = 'catalog_child' AND CONSTRAINT_NAME = 'fk_catalog_self';`).trim().split(/\r?\n/);
  assert.deepEqual(rows, [
    '1', "O'Reilly\t0007\tcategory_00_option\t1", Buffer.from(comment).toString('hex').toUpperCase(),
    'parent_part\tmodel_replay_linked\tpart_id', 'parent_tenant\tmodel_replay_linked\ttenant_id', 'catalog_child',
  ]);
}

async function verifyRestrictedModelChanges(command, projectId, profile) {
  const limited = await command('create_mysql_profile', { projectId, input: {
    ...profile.settings, name: '일부 열만 조회', username: 'column_reader',
  } });
  const session = await command('open_mysql', { profileId: limited.id, revision: limited.revision, password: secret, confirmation: 'PROD' });
  const args = { id: session.id, projectId, database: 'visible_db' };
  try {
    await assert.rejects(command('mysql_model_baseline', { ...args, projectId: randomUUID() }), /현재 프로젝트/);
    await assert.rejects(command('mysql_model_baseline', { ...args, database: 'hidden_db' }), /조회할 수 없습니다/);
    const snapshot = await command('mysql_model_baseline', args);
    assert.deepEqual(snapshot.tables.find(table => table.object.name === 'catalog_child').columns.map(column => column.name), ['id']);
    const dictionary = await command('preview_schema_dictionary', { scope: { engine: 'mysql', id: session.id, database: 'visible_db', object: 'catalog_child' } });
    assert.equal(dictionary.columns, 1);
    assert.doesNotMatch(dictionary.text, /<td>amount<\/td>|hidden_table/);
    const entity = randomUUID();
    const column = randomUUID();
    const document = { format: 2, name: '조회 범위 검증', kind: 'physical', engine: snapshot.engine,
      entities: [{ id: entity, schema: 'visible_db', name: 'catalog_child', columns: [
        { id: column, name: 'review_text', data_type: 'VARCHAR(24)', primary_key: false, required: false },
      ] }], relationships: [] };
    await assert.rejects(command('preview_mysql_model_changes', { ...args, fingerprint: snapshot.fingerprint, document,
      changes: [{ operation: 'add_column', entity, column }] }), /전체 열을 조회할 수 있는 계정/);
  } finally { await command('close_mysql', { id: session.id }); }
}

async function verifyLiveModelComparison(page, editor, document, port) {
  const ddl = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
  await ddl.getByRole('button', { name: '닫기', exact: true }).click();
  const child = document.entities.find(entity => entity.name === 'catalog_child');
  await editor.getByLabel('편집할 엔터티', { exact: true }).selectOption(child.id);
  const inspector = editor.getByRole('region', { name: '엔터티 속성', exact: true });
  const amount = inspector.getByRole('group', { name: `속성 ${child.columns.findIndex(column => column.name === 'amount') + 1}`, exact: true });
  await amount.getByLabel(/^기본값 표현식/).fill('9');
  await inspector.getByRole('button', { name: '속성 추가', exact: true }).click();
  const added = inspector.getByRole('group', { name: `속성 ${child.columns.length + 1}`, exact: true });
  await added.getByLabel('속성 이름', { exact: true }).fill('review_text');
  await added.getByLabel('자료형', { exact: true }).fill('VARCHAR(24)');
  admin(port, "ALTER TABLE visible_db.catalog_child ALTER COLUMN amount SET DEFAULT 7; INSERT INTO visible_db.catalog_child(id, amount) VALUES (401, 3);");

  await editor.getByRole('button', { name: '모델 비교', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '모델 비교', exact: true });
  await dialog.getByLabel('비교 기준', { exact: true }).selectOption('mysql');
  const database = dialog.getByLabel('기준 데이터베이스', { exact: true });
  await database.selectOption('linked_db');
  const compare = dialog.getByRole('button', { name: '비교', exact: true });
  await compare.click();
  await dialog.getByRole('status').getByText(/차이 0개 · 같은 엔터티 1개 · linked_db/).waitFor();
  await database.selectOption('visible_db');
  await dialog.getByLabel('공통 기준 버전', { exact: true }).selectOption('2');
  const childDifference = dialog.getByRole('complementary', { name: '차이가 있는 엔터티', exact: true }).getByRole('button', { name: /visible_db\.catalog_child/ });
  const selectChanges = async () => {
    await compare.click();
    await childDifference.click();
    const details = dialog.getByRole('region', { name: '선택한 엔터티의 차이', exact: true });
    await details.getByRole('row', { name: /열 · amount/ }).getByText('충돌', { exact: true }).waitFor();
    await details.getByRole('checkbox', { name: 'visible_db.catalog_child amount 변경 SQL에 포함', exact: true }).check();
    await details.getByRole('checkbox', { name: 'visible_db.catalog_child review_text 변경 SQL에 포함', exact: true }).check();
  };
  await selectChanges();
  admin(port, "SET NAMES utf8mb4; ALTER TABLE visible_db.catalog_child ADD COLUMN fixture_drift INT NULL COMMENT '회수할 주석';");
  const preview = dialog.getByRole('button', { name: '변경 DDL 미리보기 (2개)', exact: true });
  await preview.click();
  await dialog.getByRole('alert').getByText(/구조가 바뀌었습니다/).waitFor();
  await selectChanges();
  await preview.click();
  const definition = dialog.getByRole('region', { name: `${engine} 변경 SQL`, exact: true });
  const sql = await definition.locator('pre').textContent();
  assert.match(sql, /ALTER TABLE `visible_db`\.`catalog_child` ALTER COLUMN `amount` SET DEFAULT 9;/);
  assert.match(sql, /ALTER TABLE `visible_db`\.`catalog_child` ADD COLUMN `review_text` VARCHAR\(24\) NULL;/);
  assert.doesNotMatch(sql, /^\s*(?:BEGIN|COMMIT|ALTER TABLE.*DROP COLUMN)\b/im);
  assert.equal(admin(port, "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='visible_db' AND TABLE_NAME='catalog_child' AND COLUMN_NAME='review_text';").trim(), '0');
  if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
    await dialog.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-model-changes.png`) });
  }
  await definition.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
  const save = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
  const destination = path.join(root, `${engine}-model-changes.sql`);
  await save.getByLabel('새 SQL 파일 경로', { exact: true }).fill(destination);
  await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
  await save.waitFor({ state: 'hidden' });
  const exported = fs.readFileSync(destination, 'utf8');
  const rows = admin(port, `${exported}\nINSERT INTO visible_db.catalog_child(id) VALUES (402);\nSELECT id, amount, review_text IS NULL FROM visible_db.catalog_child WHERE id IN (401,402) ORDER BY id;`);
  assert.deepEqual(rows.trim().split(/\r?\n/), ['401\t3\t1', '402\t9\t1']);

  admin(port, `ALTER TABLE visible_db.catalog_child DROP COLUMN review_text, ALTER COLUMN amount SET DEFAULT 7;
    GRANT LOCK TABLES ON visible_db.* TO 'catalog_reader'@'%';
    GRANT ALTER, CREATE, INSERT ON visible_db.catalog_child TO 'catalog_reader'@'%';`);
  await selectChanges();
  const openReview = dialog.getByRole('button', { name: `${engine} 적용 검토`, exact: true });
  await openReview.click();
  const review = page.getByRole('dialog', { name: `${engine} 모델 변경 적용`, exact: true });
  const apply = review.getByRole('button', { name: '선택한 변경 적용', exact: true });
  const confirm = review.getByRole('checkbox', { name: '대상 연결과 적용할 SQL을 검토했습니다.', exact: true });
  const production = review.getByLabel('운영 환경 확인', { exact: true });
  const planned = await review.getByLabel('적용할 SQL', { exact: true }).textContent();
  assert.equal(planned.match(/^ALTER TABLE/gm)?.length, 1);
  assert.match(planned, /SET DEFAULT 9,\s+ADD COLUMN `review_text` VARCHAR\(24\) NULL,\s+ALGORITHM=INSTANT;/);
  await confirm.check();
  assert.equal(await apply.isEnabled(), false);
  await production.fill('PROD');
  admin(port, 'ALTER TABLE visible_db.catalog_child ADD COLUMN apply_drift INT NULL;');
  await apply.click();
  await review.getByRole('alert').getByText(/검토 이후 데이터베이스 구조가 바뀌었습니다/).waitFor();
  assert.equal(await apply.isEnabled(), false);
  await review.getByRole('button', { name: '비교로 돌아가기', exact: true }).click();
  admin(port, 'ALTER TABLE visible_db.catalog_child DROP COLUMN apply_drift;');
  await selectChanges();
  await openReview.click();
  await confirm.check();
  await production.fill('PROD');
  if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
    await review.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-model-sync.png`) });
  }
  await apply.click();
  await review.waitFor({ state: 'hidden' });
  const report = dialog.getByRole('region', { name: '모델 변경 적용 결과', exact: true });
  if (maria) {
    await report.getByText(/catalog_child.*적용 거부.*ALGORITHM=INSTANT/).waitFor();
    assert.deepEqual(admin(port, `INSERT INTO visible_db.catalog_child(id) VALUES (404);
      SELECT amount FROM visible_db.catalog_child WHERE id=404;
      SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='visible_db' AND TABLE_NAME='catalog_child' AND COLUMN_NAME='review_text';`).trim().split(/\r?\n/), ['7', '0']);
    // MariaDB requires COPY for tables with indexed virtual columns. Use the same fixture without that index for the INSTANT path.
    admin(port, 'ALTER TABLE visible_db.catalog_child DROP INDEX idx_catalog_expression;');
    await selectChanges();
    await openReview.click();
    await confirm.check();
    await production.fill('PROD');
    await apply.click();
    await review.waitFor({ state: 'hidden' });
  }
  try { await report.getByText(/catalog_child.*적용 및 검증 완료/).waitFor({ timeout: 5000 }); }
  catch (cause) { throw new Error(await report.innerText(), { cause }); }
  const liveRows = admin(port, `INSERT INTO visible_db.catalog_child(id) VALUES (403);
    SELECT id, amount, review_text IS NULL FROM visible_db.catalog_child WHERE id IN (401,403) ORDER BY id;`);
  assert.deepEqual(liveRows.trim().split(/\r?\n/), ['401\t3\t1', '403\t9\t1']);
  await dialog.getByRole('button', { name: '모델 병합', exact: true }).click();
  await childDifference.click();
  await dialog.getByRole('checkbox', { name: 'visible_db.catalog_child fixture_drift 병합에 포함', exact: true }).check();
  await dialog.getByRole('button', { name: '병합 미리보기', exact: true }).click();
  await dialog.getByRole('region', { name: '초안에 반영할 항목', exact: true }).getByText(/회수할 주석/).waitFor();
  await dialog.getByRole('button', { name: '초안에 반영', exact: true }).click();
  await editor.getByText('선택한 항목을 모델 초안에 병합했습니다.', { exact: true }).waitFor();
  assert.ok((await inspector.getByLabel('속성 이름', { exact: true }).evaluateAll(inputs => inputs.map(input => input.value))).includes('fixture_drift'));
}

async function verifyPartialModelSync(command, projectId, profile, port) {
  const names = ['model_apply_a', 'model_apply_b', 'model_apply_c'];
  admin(port, names.map(name => `CREATE TABLE visible_db.${name} (id INT PRIMARY KEY) ENGINE=InnoDB;`).join('\n') +
    `\nGRANT ALTER, CREATE, INSERT ON visible_db.model_apply_a TO 'catalog_reader'@'%';
      GRANT ALTER, CREATE, INSERT ON visible_db.model_apply_c TO 'catalog_reader'@'%';`);
  const { id } = await command('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  try {
    const database = 'visible_db';
    const { engine: modelEngine, fingerprint } = await command('mysql_model_baseline', { id, projectId, database });
    const entities = names.map(name => ({ id: randomUUID(), name, schema: database,
      columns: [{ id: randomUUID(), name: 'reviewed_column', data_type: 'INT', required: false, primary_key: false }] }));
    const document = { format: 2, name: '테이블별 반영 검증', kind: 'physical', engine: modelEngine, entities, relationships: [] };
    const changes = entities.map(entity => ({ operation: 'add_column', entity: entity.id, column: entity.columns[0].id }));
    const args = { id, projectId, database, fingerprint, document, changes };
    const first = await command('preview_mysql_model_sync', args);
    await command('cancel_mysql_model_sync', { id, token: first.token });
    await assert.rejects(command('apply_mysql_model_sync', { id, token: first.token, confirmed: true, production: 'PROD' }), /만료/);
    const review = await command('preview_mysql_model_sync', args);
    const apply = { id, token: review.token, confirmed: true, production: 'PROD' };
    await assert.rejects(command('apply_mysql_model_sync', { ...apply, confirmed: false }), /검토/);
    await assert.rejects(command('apply_mysql_model_sync', { ...apply, production: '' }), /PROD/);
    const report = await command('apply_mysql_model_sync', apply);
    assert.equal(report.audit_warning, false);
    assert.deepEqual(report.tables.map(table => table.state), ['applied', 'rejected', 'skipped'], JSON.stringify(report));
    assert.match(report.tables[1].detail, /권한/);
    assert.equal(admin(port, "SELECT TABLE_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='visible_db' AND COLUMN_NAME='reviewed_column';").trim(), names[0]);
    await assert.rejects(command('apply_mysql_model_sync', apply), /이미 실행/);
  } finally { await command('close_mysql', { id }); }
}

async function verifyModelTableCreation(page, command, projectId, profile, server, connectWorkspace) {
  const database = 'visible_db';
  const port = server.port;
  const column = (name, data_type, options = {}) => ({ id: randomUUID(), name, data_type, primary_key: false, required: false, ...options });
  const entity = (name, columns, schema = database) => ({ id: randomUUID(), name, schema, columns });
  const primary = { primary_key: true, required: true };
  const note = "현장 '백업' \\ 경로";
  const parent = entity('model_new_batch', [column('id', 'INT', { ...primary, identity: 'by_default' }), column('first_item', 'INT'),
    column('title', 'VARCHAR(24)', { required: true, default_sql: "'대기'", comment: note })]);
  const child = entity('model_new_item', [column('id', 'INT', primary), column('batch_id', 'INT', { required: true }),
    column('tenant_id', 'INT'), column('part_id', 'INT')]);
  child.constraints = [
    { id: randomUUID(), kind: 'unique', name: 'uq_model_item_catalog', columns: [child.columns[3].id, child.columns[2].id] },
    { id: randomUUID(), kind: 'check', name: 'ck_model_item_positive', expression: 'id > 0' },
  ];
  child.indexes = [{ id: randomUUID(), name: 'idx_model_item_batch_scan', unique: true,
    columns: [{ column: child.columns[1].id, descending: false }, { column: child.columns[0].id, descending: true }] }];
  const source = entity('model_create_reference', [column('tenant_id', 'INT'), column('part_id', 'INT')], 'linked_db');
  source.indexes = [{ id: randomUUID(), name: 'uq_model_create_reference', unique: true,
    columns: [{ column: source.columns[1].id, descending: false }, { column: source.columns[0].id, descending: true }] }];
  const seed = entity('model_create_seed', [column('id', 'INT', primary), column('code', 'VARCHAR(32)'), column('ref_id', 'INT'), column('note', 'INT')]);
  seed.indexes = [
    { id: randomUUID(), name: 'idx_seed_review', columns: [{ column: seed.columns[3].id }] },
    { id: randomUUID(), name: 'idx_seed_replace', columns: [{ column: seed.columns[0].id, descending: true }, { column: seed.columns[1].id }] },
  ];
  const collision = entity('order_view', [column('id', 'INT')]);
  const broken = entity('model_bad_item', [column('batch_id', 'VARCHAR(24)'), column('tenant_id', 'INT')]);
  const waiting = entity('model_waiting_item', [column('batch_id', 'INT')]);
  const unused = entity('model_unselected', [column('id', 'INT', { identity: 'by_default' })]);
  unused.indexes = [{ id: randomUUID(), name: 'idx_unselected_id', unique: false,
    columns: [{ column: unused.columns[0].id, descending: false }] }];
  const relation = (from, to, name, pairs, on_delete) => ({ id: randomUUID(), name, source: from.id, target: to.id,
    cardinality: 'many_to_one', identifying: false, optional: true, on_delete, on_update: 'CASCADE',
    fields: pairs.map(([left, right]) => ({ source: from.columns[left].id, target: to.columns[right].id })) });
  const document = { format: 2, name: `${engine} 새 테이블 설계`, kind: 'physical', engine: maria ? 'maria_db' : 'mysql',
    entities: [child, parent, source, seed, collision, broken, waiting, unused], relationships: [
      relation(child, parent, 'fk_new_item_batch', [[1, 0]], 'CASCADE'),
      relation(parent, child, 'fk_new_batch_first', [[1, 0]], 'SET NULL'),
      relation(child, source, 'fk_new_item_catalog', [[2, 0], [3, 1]], 'SET NULL'),
      relation(broken, source, 'fk_invalid_model_item', [[0, 1], [1, 0]], 'RESTRICT'),
      relation(waiting, parent, 'fk_waiting_batch', [[0, 0]], 'CASCADE'),
    ] };
  admin(port, `CREATE TABLE visible_db.model_create_seed (id INT PRIMARY KEY, code VARCHAR(32), ref_id INT,
      UNIQUE INDEX idx_seed_fk (ref_id), INDEX idx_seed_replace (id), INDEX idx_seed_legacy (code), INDEX idx_seed_prefix (code(4))) ENGINE=InnoDB;
    CREATE TABLE visible_db.model_seed_dependent (ref_id INT, CONSTRAINT fk_model_seed_support FOREIGN KEY (ref_id)
      REFERENCES visible_db.model_create_seed(ref_id)) ENGINE=InnoDB;
    CREATE TABLE linked_db.model_create_reference (id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT, part_id INT,
      UNIQUE INDEX uq_model_create_reference (part_id, tenant_id DESC)) ENGINE=InnoDB;
    INSERT INTO visible_db.model_create_seed VALUES (1, 'preserve', 17);
    INSERT INTO visible_db.model_seed_dependent VALUES (17);
    GRANT CREATE, ALTER, INSERT, REFERENCES, LOCK TABLES ON visible_db.* TO 'catalog_reader'@'%';
    GRANT SELECT, REFERENCES ON linked_db.model_create_reference TO 'catalog_reader'@'%';`);
  await command('create_schema_model', { projectId, document });
  const create = item => ({ operation: 'create_table', entity: item.id });
  const { id } = await command('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  try {
    const args = { id, projectId, database };
    const baseline = () => command('mysql_model_baseline', args);
    const prepare = (snapshot, changes) => command('preview_mysql_model_sync', { ...args, document, fingerprint: snapshot.fingerprint, changes });
    const apply = review => command('apply_mysql_model_sync', { id, token: review.token, confirmed: true, production: 'PROD' });
    const snapshot = await baseline();
    assert.ok(snapshot.occupied_names.includes('order_view'));
    const dropSeed = name => ({ operation: 'drop_index', entity: seed.id, name });
    const seedChange = (index, replace) => ({ operation: 'set_index', entity: seed.id, index: index.id, replace });
    const baselineSeed = snapshot.tables.find(table => table.object.name === seed.name);
    assert.equal(baselineSeed.index_catalog.find(index => index.name === 'idx_seed_fk').can_drop, false);
    assert.equal(baselineSeed.indexes.some(index => index.name === 'idx_seed_prefix'), false);
    assert.equal(baselineSeed.indexes.find(index => index.name === 'idx_seed_replace').columns[0].descending, false);
    await assert.rejects(prepare(snapshot, [dropSeed('idx_seed_fk')]), /교체하거나 삭제할 수 있는/);
    await assert.rejects(prepare(snapshot, [dropSeed('idx_seed_prefix')]), /교체하거나 삭제할 수 있는/);
    await assert.rejects(prepare(snapshot, [seedChange(seed.indexes[0], false)]), /열을 함께 선택/);
    const staleIndex = await prepare(snapshot, [dropSeed('idx_seed_legacy')]);
    admin(port, 'ALTER TABLE visible_db.model_create_seed DROP INDEX idx_seed_legacy, ADD INDEX idx_seed_legacy (code DESC);');
    await assert.rejects(apply(staleIndex), /검토 이후 데이터베이스 구조가 바뀌었습니다/);
    admin(port, 'ALTER TABLE visible_db.model_create_seed DROP INDEX idx_seed_legacy, ADD INDEX idx_seed_legacy (code);');
    await assert.rejects(prepare(snapshot, [create(collision)]), /이름이 이미 사용 중/);
    await assert.rejects(prepare(snapshot, [create(source)]), /비교한 데이터베이스/);
    await assert.rejects(prepare(snapshot, [create(child)]), /새 테이블이면 함께 선택/);
    const stale = await prepare(await baseline(), [create(child), create(parent)]);
    admin(port, 'CREATE VIEW visible_db.model_new_item AS SELECT 1 AS id;');
    await assert.rejects(apply(stale), /검토 이후 데이터베이스 구조가 바뀌었습니다/);
    admin(port, 'DROP VIEW visible_db.model_new_item;');
    const referenceDrift = await prepare(await baseline(), [create(child), create(parent)]);
    admin(port, 'ALTER TABLE linked_db.model_create_reference ADD COLUMN review_drift INT;');
    await assert.rejects(apply(referenceDrift), /검토 이후 외래 키 참조 테이블의 구조가 바뀌었습니다/);
    admin(port, 'ALTER TABLE linked_db.model_create_reference DROP COLUMN review_drift;');
    const denied = await prepare(await baseline(), [create(child), create(parent)]);
    admin(port, "REVOKE CREATE ON visible_db.* FROM 'catalog_reader'@'%';");
    const deniedReport = await apply(denied);
    assert.deepEqual(deniedReport.tables.map(table => table.state), ['rejected', 'skipped'], JSON.stringify(deniedReport));
    assert.match(deniedReport.tables[0].detail, /권한/);
    admin(port, "GRANT CREATE ON visible_db.* TO 'catalog_reader'@'%';");

    await connectWorkspace();
    await page.getByRole('button', { name: '모델', exact: true }).click();
    await page.getByRole('complementary', { name: '프로젝트 모델 목록', exact: true })
      .getByRole('button', { name: new RegExp(`^${document.name} `) }).click();
    await page.getByRole('button', { name: '모델 비교', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '모델 비교', exact: true });
    const differences = dialog.getByRole('complementary', { name: '차이가 있는 엔터티', exact: true });
    await dialog.getByLabel('비교 기준').selectOption('mysql');
    await dialog.getByLabel('기준 데이터베이스').selectOption(database);
    await dialog.getByRole('button', { name: '비교', exact: true }).click();
    const select = item => differences.getByRole('button', { name: new RegExp(`^${database}\\.${item.name} `) }).click();
    await select(collision);
    assert.equal(await dialog.getByRole('checkbox', { name: `${database}.${collision.name} 테이블 생성에 포함`, exact: true }).count(), 0);
    for (const item of [child, parent]) {
      await select(item);
      await dialog.getByRole('checkbox', { name: `${database}.${item.name} 테이블 생성에 포함`, exact: true }).check();
    }
    await select(seed);
    await dialog.getByRole('checkbox', { name: `${database}.${seed.name} note 변경 SQL에 포함`, exact: true }).check();
    for (const name of ['idx_seed_review', 'idx_seed_replace', 'idx_seed_legacy']) {
      await dialog.getByRole('checkbox', { name: `${database}.${seed.name} ${name} 변경 SQL에 포함`, exact: true }).check();
    }
    await dialog.getByText(/교체·삭제 제한/).waitFor();
    assert.equal(await dialog.getByRole('checkbox', { name: `${database}.${seed.name} idx_seed_fk 변경 SQL에 포함`, exact: true }).count(), 0);
    await dialog.getByRole('button', { name: `${engine} 적용 검토`, exact: true }).click();
    const review = page.getByRole('dialog', { name: `${engine} 모델 변경 적용`, exact: true });
    const sql = await review.getByLabel('적용할 SQL', { exact: true }).textContent();
    assert.match(sql, /CREATE TABLE `visible_db`\.`model_new_item`[\s\S]*CREATE TABLE `visible_db`\.`model_new_batch`[\s\S]*ALTER TABLE `visible_db`\.`model_new_item`/);
    assert.match(sql, /FOREIGN KEY \(`part_id`, `tenant_id`\) REFERENCES `linked_db`\.`model_create_reference` \(`part_id`, `tenant_id`\)/);
    assert.match(sql, /UNIQUE KEY `uq_model_item_catalog` \(`part_id`, `tenant_id`\)/);
    assert.match(sql, /CONSTRAINT `ck_model_item_positive` CHECK \(id > 0\)/);
    assert.match(sql, /`id` INT NOT NULL AUTO_INCREMENT/);
    assert.match(sql, /UNIQUE KEY `idx_model_item_batch_scan` \(`batch_id` ASC, `id` DESC\)/);
    assert.match(sql, /ALTER TABLE `visible_db`\.`model_create_seed`\s+ADD COLUMN `note` INT NULL,[\s\S]*ALGORITHM=INPLACE;/i);
    assert.match(sql, /DROP INDEX `idx_seed_replace`,\s+ADD KEY `idx_seed_replace` \(`id` DESC, `code` ASC\)/);
    assert.match(sql, /ADD KEY `idx_seed_review` \(`note` ASC\)/);
    assert.match(sql, /DROP INDEX `idx_seed_legacy`/);
    assert.doesNotMatch(sql, /idx_seed_prefix|idx_seed_fk/);
    assert.doesNotMatch(sql, /CREATE TABLE[^\n]*model_unselected/);
    assert.equal(admin(port, "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='visible_db' AND TABLE_NAME='model_new_item';").trim(), '0');
    const confirm = review.getByRole('button', { name: '선택한 변경 적용', exact: true });
    await review.getByLabel('대상 연결과 적용할 SQL을 검토했습니다.').check();
    assert.equal(await confirm.isDisabled(), true);
    await review.getByLabel('운영 환경 확인').fill('PROD');
    await review.getByText(/인덱스 1개 추가 · 인덱스 1개 교체 · 인덱스 1개 삭제/).waitFor();
    admin(port, 'ANALYZE TABLE visible_db.model_create_seed;');
    if (process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR) {
      await review.screenshot({ path: path.join(process.env.STACKPORT_TEST_MYSQL_DIAGRAM_DIR, `stackport-${engine}-model-create.png`) });
    }
    await confirm.click();
    const result = dialog.getByRole('region', { name: '모델 변경 적용 결과', exact: true });
    await result.waitFor();
    const states = await result.getByRole('listitem').allTextContents();
    assert.equal(states.length, 3);
    assert.ok(states.every(state => state.includes('적용 및 검증 완료')), states.join('\n'));
    const resultRows = admin(port, `SET NAMES utf8mb4;
      INSERT INTO linked_db.model_create_reference (tenant_id, part_id) VALUES (301, 401);
      INSERT INTO visible_db.model_new_batch () VALUES ();
      INSERT INTO visible_db.model_new_item VALUES (2, 1, 301, 401);
      UPDATE visible_db.model_new_batch SET first_item=2 WHERE id=1;
      UPDATE linked_db.model_create_reference SET tenant_id=302 WHERE tenant_id=301 AND part_id=401;
      SELECT title, first_item FROM visible_db.model_new_batch WHERE id=1;
      SELECT tenant_id, part_id FROM visible_db.model_new_item WHERE id=2;
      SELECT HEX(COLUMN_COMMENT) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='visible_db' AND TABLE_NAME='model_new_batch' AND COLUMN_NAME='title';
      SELECT note IS NULL FROM visible_db.model_create_seed WHERE id=1;`).trim().split(/\r?\n/);
    assert.deepEqual(resultRows, ['대기\t2', '302\t401', Buffer.from(note).toString('hex').toUpperCase(), '1']);
    assert.equal(admin(port, 'INSERT INTO visible_db.model_new_batch () VALUES (); SELECT LAST_INSERT_ID();').trim(), '2');
    assert.deepEqual(admin(port, `SELECT COLUMN_NAME, COLLATION, NON_UNIQUE FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA='visible_db' AND TABLE_NAME='model_new_item' AND INDEX_NAME='idx_model_item_batch_scan' ORDER BY SEQ_IN_INDEX;`)
      .trim().split(/\r?\n/), ['batch_id\tA\t0', 'id\tD\t0']);
    assert.equal((await baseline()).tables.find(table => table.object.name === 'model_new_batch').columns[0].identity, 'by_default');
    assert.deepEqual(admin(port, `SELECT INDEX_NAME,COLUMN_NAME,COLLATION FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA='visible_db' AND TABLE_NAME='model_create_seed' AND INDEX_NAME IN ('idx_seed_replace','idx_seed_review','idx_seed_legacy')
      ORDER BY INDEX_NAME, SEQ_IN_INDEX;`).trim().split(/\r?\n/), ['idx_seed_replace\tid\tD', 'idx_seed_replace\tcode\tA', 'idx_seed_review\tnote\tA']);
    await select(seed);
    assert.equal(await dialog.getByRole('checkbox', { name: /idx_seed_(replace|review|legacy) 변경 SQL에 포함/ }).count(), 0);
    assert.deepEqual(admin(port, 'SELECT code, ref_id FROM visible_db.model_create_seed;').trim().split('\t'), ['preserve', '17']);
    assert.throws(() => admin(port, 'INSERT INTO visible_db.model_new_item VALUES (3, 1, 302, 401);'), /uq_model_item_catalog/i);
    assert.throws(() => admin(port, 'INSERT INTO visible_db.model_new_item VALUES (0, 1, NULL, NULL);'), /ck_model_item_positive/i);

    const partial = await prepare(await baseline(), [create(broken), create(waiting), create(unused)]);
    const report = await apply(partial);
    assert.deepEqual(report.tables.map(table => table.state), ['partial', 'partial', 'applied'], JSON.stringify(report));
    assert.match(report.tables[0].detail, /테이블 생성 완료.*서버 코드/);
    assert.match(report.tables[1].detail, /외래 키 추가는 실행하지 않았습니다/);
    assert.equal(admin(port, `SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA='visible_db'
      AND TABLE_NAME IN ('model_bad_item', 'model_waiting_item');`).trim(), '0');
    assert.equal(admin(port, `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='visible_db'
      AND TABLE_NAME IN ('model_bad_item', 'model_waiting_item', 'model_unselected');`).trim(), '3');
    assert.equal(admin(port, 'INSERT INTO visible_db.model_unselected () VALUES (); SELECT LAST_INSERT_ID();').trim(), '1');
    await assert.rejects(apply(partial), /이미 실행/);
    await verifyPartialIndexSync(command, projectId, id, port, document.engine);
  } finally { await command('close_mysql', { id }); }
}

async function verifyPartialIndexSync(command, projectId, id, port, modelEngine) {
  const database = 'visible_db';
  const names = ['model_index_a', 'model_index_b', 'model_index_c'];
  admin(port, names.map(name => `CREATE TABLE ${database}.${name} (id INT PRIMARY KEY, note INT, INDEX idx_test (id)) ENGINE=InnoDB;`).join('\n') +
    `\nINSERT INTO ${database}.${names[1]} VALUES (1, 42), (2, 42);
      ALTER TABLE ${database}.${names[1]} ADD INDEX idx_old (note);`);
  const entities = names.map((name, offset) => {
    const field = (name, required = false) => ({ id: randomUUID(), name, data_type: 'INT', required, primary_key: name === 'id' });
    const columns = [field('id', true), field('note'), ...(offset === 1 ? [field('rolled_back')] : [])];
    return { id: randomUUID(), name, schema: database, columns, indexes: [
      { id: randomUUID(), name: offset === 1 ? 'idx_test' : 'idx_add', unique: offset === 1, columns: [{ column: columns[1].id }] },
    ] };
  });
  const pending = entities[1];
  const document = { format: 2, name: '인덱스 부분 적용 검증', kind: 'physical', engine: modelEngine, entities, relationships: [] };
  const changes = [
    ...entities.map((entity, index) => ({ operation: 'set_index', entity: entity.id, index: entity.indexes[0].id, replace: index === 1 })),
    { operation: 'drop_index', entity: pending.id, name: 'idx_old' },
    { operation: 'add_column', entity: pending.id, column: pending.columns[2].id },
  ];
  const args = { id, projectId, database };
  const snapshot = await command('mysql_model_baseline', args);
  const request = { ...args, document, changes, fingerprint: snapshot.fingerprint };
  const exported = await command('preview_mysql_model_changes', request);
  assert.match(exported, /SET SESSION foreign_key_checks = 1;/);
  assert.match(exported, /DROP INDEX `idx_test`,\s+ADD UNIQUE KEY `idx_test` \(`note` ASC\),\s+DROP INDEX `idx_old`,\s+ALGORITHM=INPLACE;/);
  const review = await command('preview_mysql_model_sync', request);
  assert.equal(review.sql, exported);
  const report = await command('apply_mysql_model_sync', { id, token: review.token, confirmed: true, production: 'PROD' });
  assert.deepEqual(report.tables.map(table => table.state), ['applied', 'rejected', 'skipped'], JSON.stringify(report));
  assert.match(report.tables[1].detail, /중복값.*1062/);
  assert.deepEqual(admin(port, `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA='${database}' AND TABLE_NAME IN ('${names[0]}','${names[1]}','${names[2]}') AND INDEX_NAME IN ('idx_add','idx_test','idx_old')
    ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX;`).trim().split(/\r?\n/), [
    'model_index_a\tidx_add\tnote\t1', 'model_index_a\tidx_test\tid\t1', 'model_index_b\tidx_old\tnote\t1',
    'model_index_b\tidx_test\tid\t1', 'model_index_c\tidx_test\tid\t1',
  ]);
  assert.equal(admin(port, `SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='${database}' AND COLUMN_NAME='rolled_back';`).trim(), '0');

  const child = { id: randomUUID(), name: 'model_index_child', schema: database,
    columns: ['id', 'owner_id'].map((name, offset) => ({ id: randomUUID(), name, data_type: 'INT', required: offset === 0, primary_key: offset === 0 })) };
  admin(port, `CREATE TABLE ${database}.${child.name} (id INT PRIMARY KEY, owner_id INT,
    CONSTRAINT fk_auto_index FOREIGN KEY (owner_id) REFERENCES ${database}.${names[0]}(id)) ENGINE=InnoDB;
    INSERT INTO ${database}.${names[0]} VALUES (1, 7);
    INSERT INTO ${database}.${child.name} VALUES (1, 1);`);
  const helper = admin(port, `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA='${database}' AND TABLE_NAME='${child.name}' AND COLUMN_NAME='owner_id';`).trim();
  assert.ok(helper);
  const cover = { id: randomUUID(), name: 'idx_owner_cover', columns: [child.columns[1], child.columns[0]].map(column => ({ column: column.id })) };
  child.indexes = [cover];
  const fresh = await command('mysql_model_baseline', args);
  const coverReview = await command('preview_mysql_model_sync', { ...args, fingerprint: fresh.fingerprint,
    document: { ...document, entities: [child] }, changes: [{ operation: 'set_index', entity: child.id, index: cover.id, replace: false }] });
  assert.deepEqual(coverReview.implicit_index_drops, [`\`${database}\`.\`${child.name}\` · ${helper}`]);
  assert.match(coverReview.sql, /외래 키 보조 인덱스가 자동으로 정리될 수 있습니다/);
  const coverReport = await command('apply_mysql_model_sync', { id, token: coverReview.token, confirmed: true, production: 'PROD' });
  assert.equal(coverReport.tables[0].state, 'applied', JSON.stringify(coverReport));
  const current = admin(port, `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA='${database}' AND TABLE_NAME='${child.name}' AND COLUMN_NAME='owner_id';`).trim().split(/\r?\n/);
  assert.ok(current.includes(cover.name));
  if (!current.includes(helper)) assert.match(coverReport.tables[0].detail, /서버가 기존 외래 키 보조 인덱스를 정리했습니다/);
  assert.throws(() => admin(port, `INSERT INTO ${database}.${child.name} VALUES (2, 999);`), /foreign key/i);
}

async function verifyConvertedModelDdl(command, port) {
  const database = 'model_conversion_fixture';
  const target = maria ? 'maria_db' : 'mysql';
  const uuid = 'ec7dec54-9d21-4e87-b89a-0e3d3259df09';
  const caption = "서식\\경로 '확인'";
  const field = (name, data_type, default_sql, primary_key = false) => ({
    id: randomUUID(), name, data_type, default_sql, primary_key, required: primary_key,
  });
  const table = (name, columns) => ({ id: randomUUID(), schema: database, name, columns });
  const parent = table('parent_item', [field('id', 'UUID', undefined, true)]);
  const child = table('child_item', [field('parent_id', 'UUID'), field('amount', 'NUMERIC(12,3)', '-1.250'),
    field('caption', 'TEXT', "'" + caption.replaceAll("'", "''") + "'"),
    field('created_at', 'TIMESTAMPTZ(3)', 'CURRENT_TIMESTAMP(3)'), field('payload', 'JSONB', "'{\"ok\":true}'::jsonb")]);
  const relationship = { id: randomUUID(), source: child.id, target: parent.id, name: 'fk_model_conversion',
    cardinality: 'many_to_one', identifying: false, optional: true, on_delete: 'SET DEFAULT',
    fields: [{ source: child.columns[0].id, target: parent.columns[0].id }] };
  const convert = async (source, entities, relationships) => {
    const result = await command('preview_schema_model_conversion', { engine: target, overrides: [], document: {
      format: 2, name: '실제 서버 변환 검증', kind: 'physical', engine: source, entities, relationships,
    } });
    assert.ok(result.document, JSON.stringify(result.issues));
    return command('preview_schema_model_ddl', { engine: target, document: result.document });
  };
  const ddl = await convert('postgres', [parent, child], [relationship]);
  const rows = admin(port, `SET NAMES utf8mb4;\n${ddl.sql}
    INSERT INTO ${database}.parent_item (id) VALUES ('${uuid}');
    INSERT INTO ${database}.child_item (parent_id) VALUES ('${uuid}');
    SELECT parent_id, amount, HEX(caption), created_at IS NOT NULL, JSON_UNQUOTE(JSON_EXTRACT(payload,'$.ok')) FROM ${database}.child_item;
    SELECT DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA='${database}' AND CONSTRAINT_NAME='fk_model_conversion';`);
  assert.deepEqual(rows.trim().split(/\r?\n/), [`${uuid}\t-1.250\t${Buffer.from(caption).toString('hex').toUpperCase()}\t1\ttrue`, 'RESTRICT']);
  const family = table('family_types', [field('amount', 'BIGINT(20) UNSIGNED', '18446744073709551615'),
    field('stage', "ENUM('한 칸','두  칸')", "'두  칸'")]);
  const sibling = await convert(maria ? 'mysql' : 'maria_db', [family], []);
  const familyRows = admin(port, `SET NAMES utf8mb4;\n${sibling.sql}
    INSERT INTO ${database}.family_types () VALUES (); SELECT amount, stage FROM ${database}.family_types;`);
  assert.equal(familyRows.trim(), '18446744073709551615\t두  칸');
}

async function verifyBackup(page, server) {
  const password = 'fixture-logical-backup-password';
  const source = 'backup_fixture';
  const table = 'orders`archive';
  admin(server.port, `
    CREATE DATABASE backup_fixture CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
    CREATE DATABASE backup_mixed;
    CREATE DATABASE backup_recovered CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
    CREATE TABLE backup_fixture.\`orders\`\`archive\` (id BIGINT UNSIGNED PRIMARY KEY, title VARCHAR(50), payload VARBINARY(5), notes LONGTEXT) ENGINE=InnoDB;
    INSERT INTO backup_fixture.\`orders\`\`archive\` VALUES
      (18446744073709551615, CONVERT(0xED959CEAB880 USING utf8mb4), 0x00ff0a, REPEAT(CONVERT(0xED959C USING utf8mb4), 50000));
    CREATE VIEW backup_fixture.visible_orders AS SELECT id FROM backup_fixture.\`orders\`\`archive\`;
    USE backup_fixture;
    CREATE TRIGGER title_default BEFORE INSERT ON \`orders\`\`archive\`
      FOR EACH ROW SET NEW.title = COALESCE(NEW.title, 'default');
    CREATE PROCEDURE backup_fixture.order_count() SELECT COUNT(*) FROM backup_fixture.\`orders\`\`archive\`;
    CREATE EVENT backup_fixture.backup_event ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO SELECT 1;
    CREATE TABLE backup_mixed.legacy (id INT) ENGINE=MyISAM;
    CREATE USER 'backup_reader'@'%' IDENTIFIED BY '${password}' REQUIRE X509;
    GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON backup_fixture.* TO 'backup_reader'@'%';
    GRANT SELECT ON backup_mixed.* TO 'backup_reader'@'%';
    ${maria ? "GRANT SELECT ON mysql.proc TO 'backup_reader'@'%';" : "GRANT SHOW_ROUTINE ON *.* TO 'backup_reader'@'%';"}
  `);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.setDefaultTimeout(15_000);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: engine + ' SQL 백업 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, 'MySQL · MariaDB');
  const create = page.getByRole('dialog', { name: 'MySQL 계열 연결 추가', exact: true });
  await create.getByLabel('연결 이름').fill(engine + ' 백업 서버');
  await create.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await create.getByLabel('포트').fill(String(server.port));
  await create.getByLabel('사용자 이름').fill('backup_reader');
  await create.getByLabel('시작 데이터베이스 (선택)').fill(source);
  await create.getByLabel('환경').selectOption('PROD');
  await create.getByLabel('CA 인증서 경로 (선택)').fill(server.ca);
  await create.getByText('클라이언트 인증서 (선택)', { exact: true }).click();
  await create.getByLabel('클라이언트 인증서 경로').fill(server.clientCertificate);
  await create.getByLabel('클라이언트 개인 키 경로').fill(server.clientKey);
  await create.getByRole('button', { name: '저장', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  const [profile] = await command('list_mysql_profiles', { projectId: project.id });
  const { id } = await command('open_mysql', { profileId: profile.id, revision: profile.revision, password, confirmation: 'PROD' });
  const save = async (name, changes = {}, request) => command('create_mysql_backup', {
    id, request: request ?? await command('prepare_query'), input: {
      database: source, table, contents: 'all', directory: binaryDir, destination: path.join(root, name),
      password, confirmation: 'PROD', ...changes,
    },
  });
  const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
  const contents = report => {
    const bytes = fs.readFileSync(report.path);
    assert.equal(report.size_bytes, bytes.length);
    assert.equal(report.sha256, checksum(bytes));
    assert.match(report.server_version, /^\d+\.\d+\./);
    assert.match(report.tool_version, /^\d+\.\d+\./);
    assert.equal(report.audit_warning, false);
    return bytes;
  };
  try {
    await assert.rejects(save('rejected.sql', { confirmation: '' }), /PROD/);
    await assert.rejects(save('rejected.sql', { password: 'incorrect' }), /백업 도구가 SQL 파일을 생성하지 못했습니다/);
    await assert.rejects(save('rejected.sql', { database: 'backup_mixed', table: null }), /InnoDB/);
    await assert.rejects(save('rejected.sql', { table: 'visible_orders' }), /일반 테이블/);
    const cancelled = await command('prepare_query');
    assert.equal(await command('cancel_query', { token: cancelled }), true);
    await assert.rejects(save('rejected.sql', {}, cancelled), /중단/);
    assert.equal(fs.existsSync(path.join(root, 'rejected.sql')), false);
    assert.equal(fs.readdirSync(root).some(name => name.startsWith('.stackport-mysql-')), false);

    const schema = contents(await save('테이블 구조.sql', { contents: 'schema' }));
    const data = contents(await save('table-data.sql', { contents: 'data' }));
    assert.match(schema.toString(), /CREATE TABLE/);
    assert.doesNotMatch(schema.toString(), /INSERT INTO/);
    assert.match(data.toString(), /INSERT INTO/);
    assert.doesNotMatch(data.toString(), /CREATE TABLE|CREATE.*TRIGGER/);
    assert.match(contents(await save('mixed-schema.sql', { database: 'backup_mixed', table: 'legacy', contents: 'schema' })).toString(), /CREATE TABLE.*legacy/);
    await assert.rejects(save('테이블 구조.sql'), /같은 이름/);
    assert.deepEqual(schema, fs.readFileSync(path.join(root, '테이블 구조.sql')));
    for (const sql of [schema, data]) {
      admin(server.port, Buffer.concat([Buffer.from('USE backup_recovered;\n'), sql]));
    }
    assert.equal(admin(server.port, 'SELECT id, HEX(title), HEX(payload) FROM backup_recovered.`orders``archive`;').trim(),
      '18446744073709551615\tED959CEAB880\t00FF0A');
  } finally {
    await command('close_mysql', { id });
  }

  const workspace = page.getByRole('region', { name: 'MySQL 작업 공간', exact: true });
  await workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
  await login.getByLabel('MySQL 암호').fill(password);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: 'DB 백업', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: engine + ' 논리 백업', exact: true });
  const submit = dialog.getByRole('button', { name: '백업 만들기', exact: true });
  assert.equal(await submit.isDisabled(), true);
  await dialog.getByLabel('백업 도구 폴더').fill(binaryDir);
  const destination = path.join(root, 'database.sql');
  await dialog.getByLabel('새 SQL 파일 경로').fill(destination);
  await dialog.getByLabel(engine + ' 암호', { exact: true }).fill(password);
  await dialog.getByLabel('운영 확인 문구 PROD').fill('PROD');
  await submit.click();
  await dialog.getByRole('status').filter({ hasText: 'SQL 백업을 저장했습니다.' }).waitFor();
  const archive = fs.readFileSync(destination);
  await dialog.getByText(checksum(archive), { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  await workspace.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
  assert.doesNotMatch(archive.toString(), /DROP TABLE IF EXISTS/);
  admin(server.port, 'DROP DATABASE backup_fixture;');
  admin(server.port, archive);
  assert.equal(admin(server.port, 'SELECT COUNT(*) FROM backup_fixture.visible_orders; CALL backup_fixture.order_count();').trim().replace(/\r/g, ''), '1\n1');
  assert.equal(admin(server.port, "SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='backup_fixture';").trim(), 'utf8mb4_bin');
  assert.equal(admin(server.port, "SELECT STATUS FROM information_schema.EVENTS WHERE EVENT_SCHEMA='backup_fixture' AND EVENT_NAME='backup_event';").trim(), 'DISABLED');
  assert.equal(admin(server.port, "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='backup_fixture';").trim(), '1');
  const { events } = await command('list_audit_events', { before: null });
  const backups = events.filter(event => event.operation === 'mysql.backup');
  assert.ok(backups.some(event => event.outcome === 'failed'));
  assert.ok(backups.filter(event => event.outcome === 'succeeded').length >= 4);
  assert.doesNotMatch(JSON.stringify(backups), /backup_fixture|database\.sql|logical-backup-password/);
  assert.deepEqual(errors, []);
}

async function verifyAppRestore(page, server) {
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: engine + ' 앱 복원 검증' });
  const password = maria ? rootPassword : '';
  const file = name => path.join(root, name);
  const inputs = { source: file('database.sql'), schema: null, directory: binaryDir, database: 'backup_fixture' };
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, 'MySQL · MariaDB');
  const create = page.getByRole('dialog', { name: 'MySQL 계열 연결 추가', exact: true });
  await create.getByLabel('연결 이름').fill(engine + ' 복원 서버');
  await create.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await create.getByLabel('포트').fill(String(server.port));
  await create.getByLabel('사용자 이름').fill('root');
  await create.getByLabel('시작 데이터베이스 (선택)').fill('visible_db');
  await create.getByLabel('환경').selectOption('PROD');
  await create.getByLabel('CA 인증서 경로 (선택)').fill(server.ca);
  await create.getByRole('button', { name: '저장', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  const [profile] = await command('list_mysql_profiles', { projectId: project.id });
  const { id } = await command('open_mysql', { profileId: profile.id, revision: profile.revision, password, confirmation: 'PROD' });
  const preview = async (changed = {}, request) => command('preview_mysql_restore', {
    id, request: request ?? await command('prepare_query'), input: { ...inputs, ...changed },
  });
  const apply = async (plan, changed = {}) => command('apply_mysql_restore', {
    id, request: await command('prepare_query'), token: plan.token, databaseConfirmation: plan.database,
    password, confirmation: 'PROD', trusted: true, ...changed,
  });
  const sha256 = data => createHash('sha256').update(data).digest('hex');
  const schema = file('테이블 구조.sql');
  const data = file('table-data.sql');
  const table = { source: data, schema, database: 'backup_pair' };
  try {
    await assert.rejects(preview(), /같은 이름/);
    await assert.rejects(preview({ database: 'other_name' }), /원본 이름.*backup_fixture/);
    await assert.rejects(preview({ ...table, schema: null }), /구조 전용 SQL/);
    const cancelled = await command('prepare_query');
    assert.equal(await command('cancel_query', { token: cancelled }), true);
    await assert.rejects(preview(table, cancelled), /중단/);

    const collision = await preview({ ...table, database: 'restore_collision' });
    admin(server.port, 'CREATE DATABASE restore_collision; CREATE TABLE restore_collision.sentinel (id INT); INSERT INTO restore_collision.sentinel VALUES (42);');
    await assert.rejects(apply(collision), /같은 이름/);
    assert.equal(admin(server.port, 'SELECT id FROM restore_collision.sentinel;').trim(), '42');

    const copied = file('immutable-review.sql');
    fs.copyFileSync(data, copied);
    const plan = await preview({ ...table, source: copied });
    assert.deepEqual(plan.tables, ['orders`archive']);
    assert.equal(plan.archive.sha256, sha256(fs.readFileSync(data)));
    assert.equal(plan.schema.sha256, sha256(fs.readFileSync(schema)));
    assert.equal(plan.data_only, true);
    await assert.rejects(apply(plan, { trusted: false }), /백업 출처/);
    await assert.rejects(apply(plan, { databaseConfirmation: 'wrong' }), /새 DB 이름/);
    await assert.rejects(apply(plan, { confirmation: '' }), /PROD/);
    fs.writeFileSync(copied, 'The source was edited after review.');
    const result = await apply(plan);
    assert.equal(result.status, 'verified', JSON.stringify(result));
    assert.deepEqual([result.tables, result.views, result.rows], [1, 0, 1]);
    assert.equal(result.archive_sha256, plan.archive.sha256);
    assert.equal(result.schema_sha256, plan.schema.sha256);
    assert.equal(result.audit_warning, false);
    await assert.rejects(apply(plan), /미리보기/);
    assert.equal(admin(server.port, 'SELECT id, HEX(title), HEX(payload), OCTET_LENGTH(notes) FROM backup_pair.`orders``archive`;').trim(),
      '18446744073709551615\tED959CEAB880\t00FF0A\t150000');

    const structure = await apply(await preview({ source: schema, database: 'backup_structure' }));
    assert.deepEqual([structure.status, structure.tables, structure.views, structure.rows], ['verified', 1, 0, 0]);

    const failing = file('fixture-failed-restore.sql');
    const synthetic = fs.readFileSync(data, 'utf8').replace('-- Dump completed on ', 'INSERT INTO missing_fixture_table VALUES (1);\n-- Dump completed on ');
    fs.writeFileSync(failing, synthetic);
    const partial = await apply(await preview({ ...table, source: failing, database: 'backup_partial' }));
    assert.equal(partial.status, 'partial', JSON.stringify(partial));
    assert.match(partial.message, /일부 데이터/);
    assert.equal(admin(server.port, 'SELECT COUNT(*) FROM backup_partial.`orders``archive`;').trim(), '1');
  } finally {
    await command('close_mysql', { id });
  }

  // backup_fixture was created by this isolated fixture, and the same name is embedded in the whole DB dump.
  admin(server.port, 'DROP DATABASE backup_fixture;');
  const workspace = page.getByRole('region', { name: 'MySQL 작업 공간', exact: true });
  await workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
  await login.getByLabel('MySQL 암호').fill(password);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: 'DB 복원', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: engine + ' SQL 백업 복원', exact: true });
  await dialog.getByLabel('SQL 백업 파일', { exact: true }).fill(inputs.source);
  await dialog.getByLabel('새 데이터베이스 이름', { exact: true }).fill(inputs.database);
  await dialog.getByLabel('복원 도구 폴더', { exact: true }).fill(binaryDir);
  await dialog.getByRole('button', { name: '복원 미리보기', exact: true }).click();
  await dialog.getByText(sha256(fs.readFileSync(inputs.source)), { exact: true }).waitFor();
  const submit = dialog.getByRole('button', { name: '새 DB에 복원', exact: true });
  assert.equal(await submit.isDisabled(), true);
  await dialog.getByRole('checkbox', { name: /백업 출처를 확인했고/ }).check();
  await dialog.getByLabel('새 DB 이름 확인').fill(inputs.database);
  await dialog.getByLabel(engine + ' 암호', { exact: true }).fill(password);
  assert.equal(await submit.isDisabled(), true);
  await dialog.getByLabel('운영 확인 문구 PROD').fill('PROD');
  await submit.click();
  await dialog.getByRole('status').filter({ hasText: '복원과 검증을 완료했습니다.' }).waitFor();
  await dialog.getByText('테이블 1개 · 뷰 1개 · 행 1개', { exact: true }).waitFor();
  await dialog.getByText(sha256(fs.readFileSync(inputs.source)), { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  assert.equal(admin(server.port, 'SELECT COUNT(*) FROM backup_fixture.visible_orders; CALL backup_fixture.order_count();').trim().replace(/\r/g, ''), '1\n1');
  assert.equal(admin(server.port, "SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='backup_fixture';").trim(), 'utf8mb4_bin');
  assert.equal(admin(server.port, "SELECT STATUS FROM information_schema.EVENTS WHERE EVENT_SCHEMA='backup_fixture' AND EVENT_NAME='backup_event';").trim(), 'DISABLED');
  assert.equal(admin(server.port, "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='backup_fixture';").trim(), '1');
  const { events } = await command('list_audit_events', { before: null });
  const restore = events.filter(event => event.operation.startsWith('mysql.restore'));
  assert.equal(restore.filter(event => event.outcome === 'succeeded').length, 3);
  assert.equal(restore.filter(event => event.operation === 'mysql.restore.partial' && event.outcome === 'failed').length, 1);
  assert.ok(restore.every(event => event.policy === 'mysql-native-new-database-prod-reviewed'));
  assert.doesNotMatch(JSON.stringify(restore), /backup_fixture|missing_fixture_table|database\.sql|mariadb-root-test/);
}

async function verifyGridWrites(command, reader, profile, port) {
  const session = await command('open_mysql', {
    profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD', gridEdit: true,
  });
  assert.equal(session.grid_edit, true);
  const { id } = session;
  const table = 'grid_edit_records';
  const database = 'visible_db';
  const load = (name = table, connection = id) => command('mysql_table', { id: connection, database, table: name, includeRows: true });
  const stamp = async () => (await load()).edit.rows.find(row => row.keys[1] === '18446744073709551615');
  const text = (column, value) => ({ column, value: { kind: 'text', value } });
  const preview = (stamp, changes, connection = id) => command('preview_mysql_grid_edit', { id: connection, database, table, stamp, changes });
  const apply = (token, confirmation = 'PROD') => command('apply_mysql_grid_edit', { id, token, confirmation });
  const stored = () => admin(port, "SELECT title, quantity, IFNULL(note, '<null>'), LENGTH(payload) FROM visible_db.grid_edit_records WHERE tenant='native' AND id=18446744073709551615;").trimEnd();
  try {
    const data = await load();
    assert.deepEqual(data.edit.keys, ['tenant', 'id']);
    assert.deepEqual(data.edit.columns, ['title', 'quantity', 'note']);
    assert.equal((await load(table, reader)).edit, undefined);
    assert.equal((await load('grid_edit_no_key')).edit, undefined);
    assert.equal((await load('grid_edit_myisam')).edit, undefined);
    assert.equal((await load('order_view')).edit, undefined);
    const original = await stamp();
    await assert.rejects(preview(original, [text('title', 'no-opt-in')], reader), /그리드 편집을 허용/);
    await assert.rejects(command('run_mysql_sql', { id, requestId: randomUUID(), database,
      sql: "UPDATE grid_edit_records SET quantity=1", parameters: [] }), /읽기 전용/);
    await assert.rejects(preview(original, [text('tenant', 'new-key')]), /편집할 수 없습니다/);
    await assert.rejects(preview(original, [text('generated_value', '1')]), /편집할 수 없습니다/);
    const cancelled = await preview(original, [text('title', 'cancelled')]);
    await command('discard_mysql_grid_edit', { id, token: cancelled.token });
    await assert.rejects(apply(cancelled.token), /만료/);
    assert.equal(stored(), 'before-native\t9\told\t900');

    const diff = await preview(original, [text('title', 'changed-native'), { column: 'quantity', value: { kind: 'default' } },
      { column: 'note', value: { kind: 'null' } }]);
    assert.deepEqual(diff.changes.map(cell => [cell.column, cell.before.text, cell.after.kind]),
      [['title', 'before-native', 'text'], ['quantity', '9', 'default'], ['note', 'old', 'null']]);
    await assert.rejects(apply(diff.token, ''), /PROD/);
    assert.equal(stored(), 'before-native\t9\told\t900');
    assert.deepEqual(await apply(diff.token), { status: 'applied', affected_rows: 1, audit_warning: false });
    await assert.rejects(apply(diff.token), /만료/);
    assert.equal(stored(), 'changed-native\t7\t<null>\t900');
    assert.equal(admin(port, "SELECT title FROM visible_db.grid_edit_records WHERE tenant='native' AND id=18446744073709551614;").trimEnd(), 'neighbor');

    const conflict = await preview(await stamp(), [text('title', 'after-conflict')]);
    admin(port, "UPDATE visible_db.grid_edit_records SET payload=CONCAT(REPEAT('a', 899),'z') WHERE tenant='native' AND id=18446744073709551615;");
    await assert.rejects(apply(conflict.token), /행 또는 테이블 구조가 바뀌었습니다/);
    assert.equal(stored(), 'changed-native\t7\t<null>\t900');
    const changedSchema = await preview(await stamp(), [text('title', 'stale-definition')]);
    admin(port, 'ALTER TABLE visible_db.grid_edit_records MODIFY title VARCHAR(22) NOT NULL;');
    try { await assert.rejects(apply(changedSchema.token), /행 또는 테이블 구조가 바뀌었습니다/); }
    finally { admin(port, 'ALTER TABLE visible_db.grid_edit_records MODIFY title VARCHAR(20) NOT NULL;'); }
    const bad = await preview(await stamp(), [text('title', 'rollback-title'), text('quantity', '-1')]);
    await assert.rejects(apply(bad.token), /제약/);
    assert.equal(stored(), 'changed-native\t7\t<null>\t900');
    const overflow = await preview(await stamp(), [text('title', 'x'.repeat(21)), text('quantity', '13')]);
    await assert.rejects(apply(overflow.token), /형식, 범위 또는 길이|경고/);
    assert.equal(stored(), 'changed-native\t7\t<null>\t900');
    const empty = await preview(await stamp(), [text('note', '')]);
    await apply(empty.token);
    assert.equal(stored(), 'changed-native\t7\t\t900');
    const events = (await command('list_audit_events', {})).events.filter(event => event.operation === 'mysql.grid.update');
    assert.deepEqual(events.filter(event => event.correlation_id === diff.token).map(event => event.outcome).sort(), ['started', 'succeeded']);
    assert.ok(events.some(event => event.correlation_id === bad.token && event.outcome === 'failed'));
    assert.doesNotMatch(JSON.stringify(events), /changed-native|rollback-title|after-conflict/);
  } finally { await command('close_mysql', { id }); }
}

async function verifyForeignKeyPicker(page, workspace, command, profile, port) {
  const large = '18446744073709551615';
  const fields = { database: 'visible_db', table: 'fk_picker' };
  const history = async () => (await command('list_edit_history')).filter(item =>
    item.profile_id === profile.id && item.table === 'visible_db.fk_picker' && item.operation === 'mysql.grid.update');
  const term = "한글%_O'Reilly";
  const hex = text => 'CONVERT(0x' + Buffer.from(text).toString('hex') + ' USING utf8mb4)';
  admin(port, `SET NAMES utf8mb4;
    CREATE TABLE linked_db.fk_lookup (
      tenant INT, sku BIGINT UNSIGNED, name VARCHAR(80), code VARCHAR(20), password_hint VARCHAR(32),
      private_note VARCHAR(32), payload BLOB, generated_label VARCHAR(90) AS (UPPER(name)) STORED,
      PRIMARY KEY (tenant, sku)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    INSERT INTO linked_db.fk_lookup (tenant,sku,name,code,password_hint,private_note) VALUES
      ${Array.from({ length: 31 }, (_, i) => `(1,${i + 1},'Option ${i + 1}',NULL,NULL,NULL)`).join(',')},
      (2,2,${hex("한글XYO'Reilly")},'decoy',NULL,NULL),
      (7,${large},${hex(term)},'choose-me','secret-probe','private-probe');
    CREATE TABLE visible_db.fk_picker (
      id INT PRIMARY KEY, ref_item BIGINT UNSIGNED, ref_tenant INT, hidden_id INT,
      CONSTRAINT fk_picker_parent FOREIGN KEY (ref_tenant, ref_item) REFERENCES linked_db.fk_lookup(tenant, sku),
      CONSTRAINT fk_picker_hidden FOREIGN KEY (hidden_id) REFERENCES hidden_db.hidden_parent(id)
    ) ENGINE=InnoDB;
    INSERT INTO visible_db.fk_picker VALUES (101,2,1,NULL);
    GRANT SELECT (tenant,sku,name,code,password_hint,payload,generated_label) ON linked_db.fk_lookup TO 'catalog_reader'@'%';
    GRANT UPDATE ON visible_db.fk_picker TO 'catalog_reader'@'%';
    CREATE TABLE visible_db.fk_text_parent (k VARCHAR(30) PRIMARY KEY) ENGINE=InnoDB;
    INSERT INTO visible_db.fk_text_parent VALUES (CONCAT('a',CHAR(0),'b')),('0009  ');
    CREATE TABLE visible_db.fk_text_child (id INT PRIMARY KEY, code VARCHAR(30),
      CONSTRAINT fk_text_code FOREIGN KEY(code) REFERENCES visible_db.fk_text_parent(k)) ENGINE=InnoDB;`);
  const session = await command('open_mysql', {
    profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD', gridEdit: true,
  });
  const { id } = session;
  const keys = table => command('mysql_foreign_keys', { id, ...fields, table });
  const lookup = (reference, term = '', page = 0, table = fields.table, request = randomUUID()) =>
    command('mysql_foreign_key_page', { id, ...fields, table, request, input: { reference, term, page } });
  try {
    const references = await keys(fields.table);
    assert.deepEqual(references, [{
      id: 'fk_picker_parent', schema: 'linked_db', table: 'fk_lookup',
      columns: ['ref_tenant', 'ref_item'], target_columns: ['tenant', 'sku'],
    }]);
    const [fk] = references;
    await assert.rejects(lookup({ ...fk, table: 'catalog_parent' }), /외래 키/);
    await assert.rejects(lookup({ ...fk, target_columns: ['sku', 'tenant'] }), /외래 키/);
    const first = await lookup(fk);
    assert.deepEqual(first.labels, ['name', 'code']);
    assert.equal(first.rows.length, 30);
    assert.equal(first.has_next, true);
    assert.equal(first.rows[0].labels[1], null);
    const second = await lookup(fk, '', 1);
    assert.equal(second.rows.length, 3);
    assert.equal(second.has_next, false);
    assert.equal((await lookup(fk, 'probe')).rows.length, 0);
    const match = await lookup(fk, term);
    assert.deepEqual(match.rows, [{
      values: [{ kind: 'text', value: '7' }, { kind: 'text', value: large }], labels: [term, 'choose-me'],
    }]);
    const [textKey] = await keys('fk_text_child');
    const textRows = await lookup(textKey, '', 0, 'fk_text_child');
    assert.equal(textRows.skipped, 1);
    assert.deepEqual(textRows.rows.map(row => row.values[0].value), ['0009  ']);
    await verifyForeignKeyCancellation(port, command, id, request => lookup(fk, '', 0, fields.table, request));
    assert.equal((await lookup(fk, large)).rows.length, 1);
    const [relation] = await command('mysql_relations', { id, ...fields });
    assert.equal(relation.direction, 'parent');
    admin(port, "REVOKE SELECT (sku) ON linked_db.fk_lookup FROM 'catalog_reader'@'%';");
    try {
      await assert.rejects(lookup(fk), /외래 키|권한/);
      await assert.rejects(command('mysql_related_page', {
        id, ...fields, request: randomUUID(), input: { relation, page: 0, values: match.rows[0].values },
      }), /외래 키|권한/);
    }
    finally {
      // This disposable Windows MySQL server still denies SELECT on sku
      // after re-granting the column until its ACL cache is reloaded.
      admin(port, "GRANT SELECT (sku) ON linked_db.fk_lookup TO 'catalog_reader'@'%';" + (maria ? '' : ' FLUSH PRIVILEGES;'));
    }
    assert.deepEqual(await keys(fields.table), references);
    assert.equal((await lookup(fk, large)).rows.length, 1);
    const before = await command('mysql_table', { id, ...fields, includeRows: true });
    const missing = '18446744073709551614';
    const failed = await command('preview_mysql_grid_edit', { id, ...fields, stamp: before.edit.rows[0],
      changes: [{ column: 'ref_item', value: { kind: 'text', value: missing } }] });
    await assert.rejects(command('apply_mysql_grid_edit', { id, token: failed.token, confirmation: '' }), /PROD/);
    assert.deepEqual(await history(), []);
    await assert.rejects(command('apply_mysql_grid_edit', { id, token: failed.token, confirmation: 'PROD' }), /제약/);
    const [rollback] = await history();
    assert.equal(rollback.status, 'rolled_back');
    assert.deepEqual([rollback.issue, rollback.first_row, rollback.affected_rows], ['constraint', 1, 0]);
    assert.equal(rollback.transaction_started, true);
    assert.equal(rollback.commit_attempted, false);
    assert.equal(rollback.statements.length, 1);
    assert.equal(rollback.statements[0].sql, 'UPDATE `visible_db`.`fk_picker` SET `ref_item` = ? WHERE `id` = CAST(? AS DECIMAL(20,0))');
    assert.ok(!JSON.stringify(rollback).includes(missing));
    assert.ok(!JSON.stringify(rollback).includes(failed.token));
  } finally { await command('close_mysql', { id }); }

  const stored = () => admin(port, 'SELECT ref_tenant,ref_item FROM visible_db.fk_picker WHERE id=101;').trim();
  await connectGridWriter(page, workspace);
  const objects = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰' });
  await objects.getByRole('button', { name: /fk_picker/ }).click();
  await workspace.getByRole('button', { name: '데이터 미리보기', exact: true }).click();
  const grid = workspace.getByRole('table', { name: 'MySQL 데이터 미리보기', exact: true });
  await grid.getByRole('button', { name: /행 편집/ }).click();
  const edit = page.getByRole('dialog', { name: 'MySQL 행 편집', exact: true });
  const picker = page.getByRole('dialog', { name: '참조 행 선택', exact: true });
  const rows = picker.getByRole('table', { name: '참조 행 목록' }).locator('tbody tr');
  const launch = edit.getByRole('button', { name: 'ref_item 참조 행 선택' });
  await edit.getByLabel('ref_item 변경 방식').selectOption('text');
  await verifyTextTools(edit, 'ref_item 새 값');
  await edit.getByLabel('ref_item 변경 방식').selectOption('keep');
  try { await launch.click(); }
  catch (error) {
    await page.screenshot({ path: path.join(root, 'fk-editor-failure.png') });
    throw error;
  }
  await rows.getByText('Option 1', { exact: true }).waitFor();
  assert.equal(await rows.count(), 30);
  await picker.getByRole('button', { name: '다음 참조 행 페이지' }).click();
  await rows.getByText('choose-me', { exact: true }).waitFor();
  assert.equal(await rows.count(), 3);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await edit.getByLabel('ref_item 변경 방식').inputValue(), 'keep');
  assert.equal(await edit.getByLabel('ref_tenant 변경 방식').inputValue(), 'keep');
  await edit.getByRole('button', { name: 'ref_tenant 참조 행 선택' }).click();
  await rows.getByText('Option 1', { exact: true }).waitFor();
  const search = picker.getByRole('searchbox', { name: '참조 행 검색' });
  await search.fill(term);
  await search.press('Enter');
  await rows.getByText('choose-me', { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await rows.getByRole('button', { name: '선택', exact: true }).click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await edit.getByLabel('ref_tenant 새 값').inputValue(), '7');
  assert.equal(await edit.getByLabel('ref_item 새 값').inputValue(), large);
  assert.equal(stored(), '1\t2');
  await edit.getByRole('button', { name: '변경 미리보기', exact: true }).click();
  const diff = edit.getByRole('table', { name: '변경 전후' });
  await diff.getByText(large, { exact: true }).waitFor();
  assert.equal(await diff.locator('tbody tr').count(), 2);
  const apply = edit.getByRole('button', { name: '변경 적용', exact: true });
  assert.equal(await apply.isDisabled(), true);
  assert.equal(stored(), '1\t2');
  await edit.getByLabel('운영 환경 확인').fill('PROD');
  await apply.click();
  await edit.waitFor({ state: 'detached' });
  await grid.getByText(large, { exact: true }).waitFor();
  assert.equal(stored(), '7\t' + large);
  await workspace.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
  const result = await history();
  assert.deepEqual(result.map(item => item.status), ['committed', 'rolled_back']);
  const [entry] = result;
  assert.deepEqual([entry.engine, entry.environment, entry.planned_rows, entry.affected_rows], [engine.toLowerCase(), 'PROD', 1, 1]);
  assert.equal(entry.commit_attempted, true);
  assert.equal(entry.statements.length, 1);
  const [write] = entry.statements;
  assert.match(write.sql, /^UPDATE `visible_db`\.`fk_picker` SET /);
  assert.match(write.sql, /`ref_item` = \?/);
  assert.match(write.sql, /`ref_tenant` = \?/);
  assert.match(write.sql, / WHERE `id` = CAST\(\? AS DECIMAL\(20,0\)\)$/);
  assert.deepEqual([write.first_row, write.rows, write.repetitions], [1, 1, 1]);
  assert.ok(!JSON.stringify(result).includes(large));
  assert.ok(!JSON.stringify(result).includes(secret));
}

async function verifyMysqlRelations(page, workspace, command, projectId, profile, port, connectWorkspace) {
  const large = '18446744073709551615';
  const child = { database: 'visible_db', table: 'fk_picker' };
  const parent = { database: 'linked_db', table: 'fk_lookup' };
  const text = value => ({ kind: 'text', value });
  // Reconnect without opting into grid writes. The selected keys now contain
  // the maximal unsigned integer saved by the approval flow above.
  await connectWorkspace();
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const objects = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰' });
  await objects.getByRole('button', { name: /fk_picker/ }).click();
  await button(workspace, '데이터 미리보기').click();
  const grid = workspace.getByRole('table', { name: 'MySQL 데이터 미리보기', exact: true });
  await grid.getByText(large, { exact: true }).waitFor();
  assert.equal(await grid.getByRole('button', { name: /행 편집/ }).count(), 0);
  const dialog = page.getByRole('dialog', { name: '참조 탐색', exact: true });
  const tabs = dialog.getByRole('tablist', { name: '참조 탭', exact: true });
  const related = name => dialog.getByRole('table', { name: name + ' 관련 행', exact: true });
  const parentRows = related('linked_db.fk_lookup');
  const childRows = related('visible_db.fk_picker');
  const explore = scope => button(scope, '1행 참조 탐색').click();
  try {
    await explore(grid);
    await button(dialog, '부모 linked_db.fk_lookup 열기').click();
    await parentRows.getByText('choose-me', { exact: true }).waitFor();
    await parentRows.getByText(large, { exact: true }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /password_hint|secret-probe|private_note|private-probe|hidden_db/);
    await explore(parentRows);
    await button(dialog, '자식 visible_db.fk_picker 열기').click();
    await childRows.getByText('101', { exact: true }).waitFor();
    await childRows.getByText(large, { exact: true }).waitFor();
    await tabs.getByRole('tab', { name: 'linked_db.fk_lookup', exact: true }).click();
    await parentRows.getByText('choose-me', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await grid.getByText(large, { exact: true }).waitFor();
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'mysql-relation-failure.png') });
    throw error;
  }
  // Add a neighbouring key that would collide if compared via double, and
  // enough matching children to exercise page boundaries and primary ordering.
  const neighbour = '18446744073709551614';
  admin(port, `INSERT INTO linked_db.fk_lookup (tenant,sku,name) VALUES (7,${neighbour},'adjacent');
    INSERT INTO visible_db.fk_picker (id,ref_item,ref_tenant) VALUES
      (102,${neighbour},7),(103,NULL,7),
      ${Array.from({ length: 50 }, (_, i) => `(${200 + i},${large},7)`).join(',')};
    GRANT SELECT ON visible_db.fk_picker TO 'column_reader'@'%';
    GRANT SELECT (tenant,sku,name,code) ON linked_db.fk_lookup TO 'column_reader'@'%';`);
  await button(workspace, '새로 고침').click();
  await grid.getByText('246', { exact: true }).waitFor();
  await verifyRecordForm(page, workspace, grid, {
    root, engine, size: 50,
    values: n => [String(n <= 3 ? 100 + n : 196 + n), n === 2 ? neighbour : large],
  });
  await button(workspace, 'MySQL 연결 끊기').click();
  const reader = await command('create_mysql_profile', { projectId, input: {
    ...profile.settings, name: '조회 전용 참조 탐색', username: 'column_reader',
  } });
  const { id, grid_edit } = await command('open_mysql', {
    profileId: reader.id, revision: reader.revision, password: secret, confirmation: 'PROD', gridEdit: false,
  });
  assert.equal(grid_edit, false);
  const relations = source => command('mysql_relations', { id, ...source });
  const fetchRows = (source, relation, page = 0, request = randomUUID()) => command('mysql_related_page', {
    id, ...source, request, input: { relation, page, values: [text('7'), text(large)] },
  });
  const count = (source, filters = [], request = randomUUID()) => command('mysql_record_count', {
    id, ...source, request, clauses: { filters, sort: [], conjunction: 'all' },
  });
  try {
    const matches = [{ column: 'ref_item', condition: { kind: 'eq', value: text(large) } }];
    assert.equal(await count(child), '53');
    assert.equal(await count(child, matches), '51', 'COUNT must not merge adjacent unsigned keys or stop at the grid page size');
    assert.equal(await count(child, [{ column: 'ref_item', condition: { kind: 'is_null' } }]), '1');
    await assert.rejects(count(parent, [{ column: 'private_note', condition: { kind: 'is_null' } }]), /표시되는 열|조회 권한/);
    const allowed = [{ column: 'code', condition: { kind: 'eq', value: text('choose-me') } }];
    assert.equal(await count(parent, allowed), '1');
    await verifyForeignKeyCancellation(port, command, id, request => count(parent, allowed, request));
    assert.equal(await count(child, matches), '51');
    const parents = await relations(child);
    const children = await relations(parent);
    assert.equal(parents.length, 1);
    assert.equal(children.length, 1);
    const [up] = parents;
    const [down] = children;
    assert.deepEqual([up.direction, up.schema, up.table], ['parent', parent.database, parent.table]);
    assert.deepEqual([down.direction, down.schema, down.table], ['child', child.database, child.table]);
    assert.deepEqual(up.columns, ['ref_tenant', 'ref_item']);
    assert.deepEqual(up.target_columns, ['tenant', 'sku']);
    assert.deepEqual(down.columns, up.target_columns);
    assert.deepEqual(down.target_columns, up.columns);
    const hit = await fetchRows(child, up);
    assert.deepEqual(hit.columns, ['tenant', 'sku', 'name', 'code']);
    assert.deepEqual(hit.rows.map(row => row[1].display), [large]);
    const first = await fetchRows(parent, down);
    const last = await fetchRows(parent, down, 1);
    assert.equal(first.has_next, true);
    assert.equal(last.has_next, false);
    assert.equal(first.rows.length, 50);
    assert.deepEqual(first.rows.map(row => row[0].display), ['101', ...Array.from({length: 49}, (_, i) => String(200 + i))]);
    assert.deepEqual(last.rows.map(row => row[0].display), ['249']);
    await assert.rejects(fetchRows(child, { ...up, table: 'catalog_parent' }), /외래 키/);
    await assert.rejects(fetchRows(parent, { ...down, target_columns: ['ref_item', 'ref_tenant'] }), /외래 키/);
    await verifyForeignKeyCancellation(port, command, id, request => fetchRows(child, up, 0, request));
    assert.equal((await fetchRows(child, up)).rows.length, 1);
    admin(port, 'ALTER TABLE visible_db.fk_picker DROP FOREIGN KEY fk_picker_parent;');
    await assert.rejects(fetchRows(parent, down), /외래 키/);
  } finally { await command('close_mysql', { id }); }
}

async function verifyForeignKeyCancellation(port, command, id, lookup) {
  const holder = spawn(client, ['--no-defaults', '--protocol=TCP', '-h', '127.0.0.1', '-P', String(port), '-u', 'root',
    maria ? '--skip-ssl' : '--ssl-mode=DISABLED', '--batch',
    '--execute=LOCK TABLES linked_db.fk_lookup WRITE; SELECT SLEEP(20) AS picker_lock_holder; UNLOCK TABLES;'], {
    cwd: root, windowsHide: true, stdio: 'ignore', env: { ...process.env, MYSQL_PWD: maria ? rootPassword : '' },
  });
  let lock;
  try {
    for (let i = 0; i < 40 && holder.exitCode === null; i++) {
      lock = admin(port, "SELECT ID FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND INFO LIKE '%picker_lock_holder%';").trim();
      if (/^\d+$/.test(lock)) break;
      await delay(100);
    }
    assert.match(lock || '', /^\d+$/);
    const requestId = randomUUID();
    const interrupted = assert.rejects(lookup(requestId), /요청을 중단했습니다/);
    let stopped = false;
    for (let i = 0; i < 35 && !stopped; i++) {
      await delay(120);
      stopped = await command('cancel_mysql_sql', { id, requestId });
    }
    await interrupted;
    assert.ok(stopped);
  } finally {
    if (/^\d+$/.test(lock)) admin(port, `KILL CONNECTION ${lock};`);
    if (holder.exitCode === null) holder.kill();
  }
}

async function connectGridWriter(page, workspace) {
  await workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
  const optIn = login.getByLabel('이 연결에서 데이터 그리드 편집 허용');
  assert.equal(await optIn.isChecked(), false);
  await optIn.check();
  await login.getByLabel('MySQL 암호').fill(secret);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
}

async function verifyGridWriteControls(page, workspace, port) {
  await connectGridWriter(page, workspace);
  const objects = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰' });
  await objects.getByRole('button', { name: /grid_edit_records/ }).click();
  await workspace.getByRole('button', { name: '데이터 미리보기', exact: true }).click();
  const grid = workspace.getByRole('table', { name: 'MySQL 데이터 미리보기', exact: true });
  const enter = () => grid.getByRole('row').filter({ hasText: 'before-ui' }).getByRole('button', { name: /행 편집/ }).click();
  await enter();
  const edit = page.getByRole('dialog', { name: 'MySQL 행 편집', exact: true });
  await edit.getByLabel('title 변경 방식').selectOption('text');
  await edit.getByLabel('title 새 값').fill('cancelled-ui');
  await page.keyboard.press('Escape');
  await edit.getByText('적용하지 않은 변경이 있습니다.', { exact: true }).waitFor();
  await edit.getByRole('button', { name: '변경 버리기', exact: true }).click();
  await enter();
  await edit.getByLabel('title 변경 방식').selectOption('text');
  await edit.getByLabel('title 새 값').fill('saved-ui');
  await edit.getByLabel('quantity 변경 방식').selectOption('default');
  await edit.getByRole('button', { name: '변경 미리보기', exact: true }).click();
  const diff = edit.getByRole('table', { name: '변경 전후', exact: true });
  await diff.getByText('saved-ui', { exact: true }).waitFor();
  await diff.getByText('서버 기본값', { exact: true }).waitFor();
  const apply = edit.getByRole('button', { name: '변경 적용', exact: true });
  assert.equal(await apply.isDisabled(), true);
  await edit.getByLabel('운영 환경 확인').fill('PROD');
  await apply.click();
  await edit.waitFor({ state: 'detached' });
  await grid.getByText('saved-ui', { exact: true }).waitFor();
  assert.equal(admin(port, "SELECT title, quantity FROM visible_db.grid_edit_records WHERE tenant='ui' AND id=1;").trimEnd(), 'saved-ui\t7');
  await workspace.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
}

function identitySettings(server) {
  return { username: 'certificate_reader', client_certificate_path: server.clientCertificate, client_key_path: server.clientKey };
}

async function verifyClientIdentity(page, command, project, server, alternate) {
  const open = profile => command('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  await assert.rejects(open(await alternate('인증서 없는 계정', { username: 'certificate_reader' })), /사용자 이름과 암호/);
  await assert.rejects(open(await alternate('일치하지 않는 개인 키', { ...identitySettings(server), client_key_path: server.key })), /인증서와 개인 키가 서로 일치/);
  await assert.rejects(open(await alternate('사라진 개인 키', { ...identitySettings(server), client_key_path: path.join(root, 'absent.key') })), /클라이언트 개인 키 파일/);
  const invalidKey = path.join(root, 'not-a-key.pem');
  fs.writeFileSync(invalidKey, 'This test file is not a private key.');
  await assert.rejects(open(await alternate('잘못된 개인 키 형식', { ...identitySettings(server), client_key_path: invalidKey })), /개인 키의 PEM 형식/);

  const name = engine + ' 클라이언트 인증 검증';
  await chooseDatabase(page, 'MySQL · MariaDB');
  const create = page.getByRole('dialog', { name: 'MySQL 계열 연결 추가', exact: true });
  await create.getByLabel('연결 이름').fill(name);
  await create.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await create.getByLabel('포트').fill(String(server.port));
  await create.getByLabel('사용자 이름').fill('certificate_reader');
  await create.getByLabel('시작 데이터베이스 (선택)').fill('visible_db');
  await create.getByLabel('CA 인증서 경로 (선택)').fill(server.ca);
  await create.getByText('클라이언트 인증서 (선택)', { exact: true }).click();
  await create.getByLabel('클라이언트 인증서 경로').fill(server.clientCertificate);
  await create.getByLabel('클라이언트 개인 키 경로').fill(server.clientKey);
  await create.getByRole('button', { name: '저장', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  const saved = (await command('list_mysql_profiles', { projectId: project.id })).find(item => item.settings.name === name);
  assert.equal(saved.settings.client_certificate_path, server.clientCertificate);
  assert.equal(saved.settings.client_key_path, server.clientKey);
  assert.doesNotMatch(JSON.stringify(saved), /BEGIN .*PRIVATE KEY|stackport-mysql-catalog-test/);
  const workspace = page.getByRole('region', { name: 'MySQL 작업 공간', exact: true });
  await workspace.getByRole('heading', { name, exact: false }).waitFor();
  await workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
  await login.getByText('TLS 클라이언트 인증서 사용', { exact: true }).waitFor();
  await login.getByLabel('MySQL 암호').fill(secret);
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await workspace.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
}

async function verifyTunnel(page, command, workspace, project, profile, server, alternate) {
  const gateway = await startGateway(server.port, ['localhost', '127.0.0.1']);
  let jump;
  const running = new Set();
  const stop = async tunnel => {
    await command('stop_ssh_tunnel', { id: tunnel.id });
    running.delete(tunnel.id);
  };
  try {
    jump = await startGateway(gateway.port, ['127.0.0.1']);
    const ssh = (name, port) => command('create_ssh_profile', { projectId: project.id, input: {
      name, host: '127.0.0.1', port, username: 'fixture', environment: 'DEV',
    } });
    const gatewayProfile = await ssh('DB 게이트웨이', gateway.port);
    const jumpProfile = await ssh('DB 점프', jump.port);
    const create = (name, host) => command('create_ssh_tunnel', { projectId: project.id, input: {
      name, ssh_profile_id: gatewayProfile.id, kind: 'local', listen_port: 0, target_host: host, target_port: server.port,
    } });
    const tunnel = await create('데이터베이스 보고서 터널', 'localhost');
    const mismatchedTunnel = await create('이름 불일치 터널', '127.0.0.1');
    const authentication = { kind: 'password', password: 'fixture-gateway' };
    const start = entry => command('start_ssh_tunnel', {
      tunnel: entry, profile: gatewayProfile, authentication, hops: [{ profile: jumpProfile, authentication }], confirmation: '',
    });
    const startRunning = async entry => {
      assert.equal((await start(entry)).status, 'open');
      running.add(entry.id);
    };
    const profileArgs = item => ({ profileId: item.id, revision: item.revision });
    const options = item => command('mysql_tunnel_options', profileArgs(item));
    const open = (item, route = tunnel) => command('open_mysql', {
      ...profileArgs(item), password: secret, confirmation: 'PROD', tunnelId: route.id,
    });
    assert.deepEqual(await options(profile), []);
    await assert.rejects(open(profile), /실행 중인 로컬 SSH 터널/);
    for (const [stage, host] of [['경유 1 · DB 점프', jump], ['대상 · DB 게이트웨이', gateway]]) {
      const trust = await start(tunnel);
      assert.equal(trust.status, 'trust_required');
      assert.equal(trust.stage, stage);
      assert.ok(trust.host.keys.some(key => key.fingerprint === host.fingerprint));
      await command('trust_ssh_host', { token: trust.host.token, fingerprint: host.fingerprint, confirmation: '' });
    }
    await startRunning(tunnel);
    await startRunning(mismatchedTunnel);
    assert.deepEqual((await options(profile)).map(route => route.id), [tunnel.id]);
    await assert.rejects(open(profile, mismatchedTunnel), /실행 중인 로컬 SSH 터널/);
    const wrongHost = await alternate('터널 TLS 이름 불일치', { host: '127.0.0.1' });
    await assert.rejects(open(wrongHost, mismatchedTunnel), /TLS 인증서/);
    await assert.rejects(open(await alternate('터널 CA 불일치', { ca_path: null })), /TLS 인증서/);
    const other = await command('create_project', { name: engine + ' 다른 프로젝트' });
    const otherProfile = await command('create_mysql_profile', { projectId: other.id, input: profile.settings });
    assert.deepEqual(await options(otherProfile), []);
    await assert.rejects(open(otherProfile), /실행 중인 로컬 SSH 터널/);

    const before = gateway.forwarded();
    const session = await open(await alternate('터널 클라이언트 인증', identitySettings(server)));
    assert.equal(session.tunnel.id, tunnel.id);
    assert.ok((await command('mysql_databases', { id: session.id, search: '', page: 0 })).items.includes('visible_db'));
    const monitorId = await command('open_mysql_monitor', { id: session.id });
    const activity = await command('mysql_server_activity', {
      id: session.id, monitorId, input: { filter: 'all', slow_seconds: 1, page: 0, include_sql: false },
    });
    assert.equal(activity.server.version, session.version);
    const exportResult = await command('export_mysql', {
      id: session.id, requestId: randomUUID(),
      source: { kind: 'sql', sql: 'SELECT 19 AS tunneled_export', database: null, parameters: [] },
      options: { destination: path.join(root, 'tunneled-export.json'), format: 'json', include_header: true, spreadsheet_safe: true },
    });
    assert.equal(exportResult.status, 'exported');
    assert.equal(gateway.forwarded(), before + 3);
    assert.ok(jump.forwarded() > 0);

    const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
    const submit = login.getByRole('button', { name: '연결', exact: true });
    const route = login.getByLabel('연결 경로');
    const enterLogin = async () => {
      await workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click();
      await login.getByLabel('MySQL 암호').fill(secret);
      await login.getByLabel('운영 환경 확인').fill('PROD');
    };
    await enterLogin();
    await route.selectOption(tunnel.id);
    await submit.click();
    await workspace.getByText(/SSH 터널 데이터베이스 보고서 터널/).waitFor();
    await workspace.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
    const editor = workspace.getByLabel('MySQL SQL 문장', { exact: true });
    const run = workspace.getByRole('button', { name: '문장 실행', exact: true });
    const sql = "SELECT 'ssh-jump-fixture' AS routed_value";
    await editor.fill(sql);
    await run.click();
    await workspace.getByRole('table', { name: 'MySQL SQL 결과 표' }).getByText('ssh-jump-fixture', { exact: true }).waitFor();
    assert.equal(gateway.forwarded(), before + 5);

    const interrupted = assert.rejects(command('run_mysql_sql', {
      id: session.id, requestId: randomUUID(), database: null, sql: 'SELECT SLEEP(10)', parameters: [],
    }), /중단|통신/);
    for (let attempt = 0; attempt < 30 && gateway.forwarded() === before + 5; attempt++) await delay(100);
    assert.equal(gateway.forwarded(), before + 6);
    await stop(tunnel);
    await interrupted;
    await workspace.getByRole('alert').filter({ hasText: /SSH 터널.*중단되어 MySQL 연결이 닫혔습니다/ }).waitFor();
    await assert.rejects(command('mysql_databases', { id: session.id, search: '', page: 0 }), /연결이 닫혔습니다/);
    await enterLogin();
    await route.getByRole('option', { name: /사용할 수 없음/ }).waitFor({ state: 'attached' });
    assert.equal(await route.inputValue(), tunnel.id);
    assert.equal(await submit.isDisabled(), true);
    await startRunning(tunnel);
    await login.getByRole('button', { name: '터널 목록 새로 고침', exact: true }).click();
    await submit.click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), sql);
    await run.click();
    await workspace.getByRole('table', { name: 'MySQL SQL 결과 표' }).getByText('ssh-jump-fixture', { exact: true }).waitFor();
    assert.equal(gateway.forwarded(), before + 8);
    await assert.rejects(command('mysql_databases', { id: session.id, search: '', page: 0 }), /연결이 닫혔습니다/);
    await workspace.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
  } finally {
    try { for (const id of running) await stop({ id }); }
    finally { jump?.close(); gateway.close(); }
  }
}

async function verifyMonitor(command, id, openAs, server) {
  const openMonitor = id => command('open_mysql_monitor', { id });
  const closeMonitor = (id, monitorId) => command('close_mysql_monitor', { id, monitorId });
  const read = (id, monitorId, filter = 'all', includeSql = false, slow = 1) => command('mysql_server_activity', {
    id, monitorId, input: { filter, slow_seconds: slow, page: 0, include_sql: includeSql },
  });
  const processes = [];
  const monitors = [];
  const extraSessions = [];
  const start = (user, sql) => {
    const rootUser = user === 'root';
    const tls = rootUser ? [maria ? '--skip-ssl' : '--ssl-mode=DISABLED']
      : [`--ssl-ca=${server.ca}`, maria ? '--ssl-verify-server-cert' : '--ssl-mode=VERIFY_IDENTITY'];
    const child = spawn(client, ['--no-defaults', '--protocol=TCP', '-h', rootUser ? '127.0.0.1' : 'localhost',
      '-P', String(server.port), '-u', user, ...tls, '--batch', `--execute=${sql}`], {
      cwd: root, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, MYSQL_PWD: rootUser ? (maria ? rootPassword : '') : secret },
    });
    const entry = { process: child, id: null };
    processes.push(entry);
    return entry;
  };
  async function awaitProcess(entry, marker) {
    for (let attempt = 0; attempt < 40 && entry.process.exitCode === null; attempt++) {
      const result = admin(server.port, `SELECT ID FROM information_schema.PROCESSLIST
        WHERE ID <> CONNECTION_ID() AND INFO LIKE '%${marker}%' ORDER BY ID LIMIT 1;`).trim();
      if (/^\d+$/.test(result)) { entry.id = result; return result; }
      await delay(100);
    }
    throw new Error('The isolated lock fixture did not start: ' + marker);
  }
  async function monitorFor(base) {
    const monitorId = await openMonitor(base);
    monitors.push([base, monitorId]);
    return monitorId;
  }
  try {
    const limited = await monitorFor(id);
    const first = await read(id, limited);
    assert.match(first.server.version, maria ? /MariaDB/ : /^8\./);
    assert.match(first.server.max_connections, /^\d+$/);
    assert.match(first.counters.uptime, /^\d+$/);
    assert.match(first.counters.connections, /^\d+$/);
    assert.equal(first.lock_metadata, 'restricted');
    assert.ok(first.sessions.some(session => session.username === 'catalog_reader'));
    assert.ok(first.sessions.every(session => session.sql === null));
    await assert.rejects(read(id, limited, 'slow', false, 0), /느린 실행 기준/);

    const authorized = (await openAs('monitor_reader')).id;
    extraSessions.push(authorized);
    const monitor = await monitorFor(authorized);
    const holder = await awaitProcess(start('root',
      `START TRANSACTION; UPDATE visible_db.monitor_case SET watch_counter=watch_counter+1 WHERE id=1;
       SELECT SLEEP(90) AS monitor_lock_holder, '${'x'.repeat(2300)}' AS monitor_preview; ROLLBACK;`),
    'monitor_lock_holder');
    const waiter = await awaitProcess(start(maria ? 'root' : 'monitor_limited',
      'START TRANSACTION; UPDATE visible_db.monitor_case SET watch_counter=watch_counter+2 WHERE id=1; ROLLBACK;'),
    'watch_counter+2');
    let blocked;
    for (let attempt = 0; attempt < 12; attempt++) {
      const snapshot = await read(authorized, monitor, 'blocked', true);
      assert.equal(snapshot.lock_metadata, 'available');
      blocked = snapshot.sessions.find(row => row.id === waiter && row.blocker_ids.includes(holder));
      if (blocked) break;
      await delay(150);
    }
    assert.ok(blocked, 'A real InnoDB waiter should identify the lock holder');
    assert.equal(blocked.lock_wait, true);
    assert.match(blocked.sql, /watch_counter\+2/);
    assert.equal(blocked.hidden_blocker, false);
    let slow;
    for (let attempt = 0; attempt < 10; attempt++) {
      slow = (await read(authorized, monitor, 'slow', true)).sessions.find(row => row.id === holder);
      if (slow) break;
      await delay(150);
    }
    assert.ok(slow, 'An active query should appear after crossing the slow execution threshold');
    assert.match(slow.sql, /monitor_lock_holder/);
    assert.equal(slow.sql.length, 2048);
    assert.equal(slow.sql_truncated, true);
    const restricted = await read(id, limited, 'all', true);
    assert.ok(!restricted.sessions.some(row => row.id === waiter || row.id === holder));

    if (!maria) {
      const privateBase = (await openAs('monitor_limited')).id;
      extraSessions.push(privateBase);
      const privateMonitor = await monitorFor(privateBase);
      const ownWait = (await read(privateBase, privateMonitor, 'blocked', true)).sessions.find(row => row.id === waiter);
      assert.ok(ownWait);
      assert.equal(ownWait.hidden_blocker, true);
      assert.deepEqual(ownWait.blocker_ids, []);
    }
    await closeMonitor(id, limited);
    await assert.rejects(read(id, limited), /모니터 연결이 닫혔습니다/);
    const reopened = await monitorFor(id);
    await closeMonitor(id, limited);
    assert.ok((await read(id, reopened)).sessions.length > 0);
    assert.ok((await command('mysql_databases', { id, search: 'visible', page: 0 })).items.includes('visible_db'));
  } finally {
    for (const [base, monitor] of monitors) await closeMonitor(base, monitor);
    for (const session of extraSessions) await command('close_mysql', { id: session });
    for (const { process, id } of processes.reverse()) {
      if (process.exitCode !== null) continue;
      if (id) {
        try { admin(server.port, `KILL ${id};`); } catch {}
      }
      if (process.exitCode === null) process.kill();
    }
  }
}

async function verifyMonitorControls(page, workspace) {
  // Switching back from the diagram's linked database clears the previous table.
  // Establish the selection the monitor must preserve, independent of previous checks.
  const list = workspace.getByRole('region', { name: 'MySQL 테이블과 뷰', exact: true });
  await list.getByRole('button', { name: /catalog_child/ }).click();
  const heading = workspace.getByRole('region', { name: 'MySQL 객체 상세' })
    .getByRole('heading', { name: 'catalog_child', exact: true });
  await heading.waitFor();
  const toggle = workspace.getByRole('button', { name: '서버 모니터', exact: true });
  await toggle.click();
  const monitor = workspace.getByRole('region', { name: 'MySQL 서버 모니터', exact: true });
  await monitor.getByRole('button', { name: '모니터 연결', exact: true }).click();
  const sessions = monitor.getByRole('table', { name: 'MySQL 세션 활동', exact: true });
  await sessions.getByText('catalog_reader', { exact: true }).waitFor();
  await monitor.getByText('현재 계정에 잠금 관계 조회 권한이 없습니다.', { exact: false }).waitFor();
  assert.equal(await sessions.getByRole('columnheader', { name: '실행 SQL', exact: true }).count(), 0);
  await monitor.getByLabel('실행 SQL 가져오기').check();
  await sessions.getByRole('columnheader', { name: '실행 SQL', exact: true }).waitFor();
  const stamp = monitor.getByText(/서버 시간대.*조회/);
  const previous = await stamp.textContent();
  await monitor.getByLabel('5초마다 새로 고침').check();
  await page.waitForFunction(prior => {
    const text = document.querySelector('.mysql-monitor [aria-label="MySQL 세션 활동"]');
    const notes = Array.from(document.querySelectorAll('.mysql-monitor .mysql-monitor-note'));
    return text && notes.some(note => note.textContent.includes('서버 시간대') && note.textContent !== prior);
  }, previous, { timeout: 12000 });
  await toggle.click();
  await monitor.waitFor({ state: 'detached' });
  await heading.waitFor();
}

async function verifyStructure(command, id) {
  const read = (table, section, database = 'visible_db', page = 0) => command('mysql_structure', { id, database, table, section, page });
  const byName = (items, name) => {
    const item = items.find(item => item.name === name);
    assert.ok(item, 'Missing catalog entry: ' + name);
    return item;
  };
  const indexes = await read('catalog_child', 'indexes');
  assert.equal(indexes.section, 'indexes');
  assert.equal(indexes.has_next, false);
  const prefix = byName(indexes.items, 'idx_catalog_prefix');
  assert.equal(prefix.method, 'BTREE');
  assert.equal(prefix.visible, false);
  assert.equal(prefix.unique, false);
  assert.deepEqual(prefix.parts.map(part => [part.column, part.order, part.prefix]), [['code', 'D', 4], ['id', 'A', null]]);
  const expression = byName(indexes.items, 'idx_catalog_expression').parts[0];
  if (maria) assert.equal(expression.column, 'code_lower');
  else {
    assert.equal(expression.column, null);
    assert.match(expression.expression.text, /lower\(.?code.?\)/i);
  }
  assert.equal(byName(indexes.items, 'uq_tenant_code').unique, true);

  const { items: constraints } = await read('catalog_child', 'constraints');
  const foreign = byName(constraints, 'fk_catalog_parent');
  assert.equal(foreign.kind, 'FOREIGN KEY');
  assert.deepEqual(foreign.columns, [
    { local: 'parent_part', referenced: 'part_id' },
    { local: 'parent_tenant', referenced: 'tenant_id' },
  ]);
  assert.equal(foreign.reference.database, 'linked_db');
  assert.equal(foreign.reference.object.name, 'catalog_parent');
  assert.equal(foreign.on_update, maria ? null : 'CASCADE');
  assert.equal(foreign.on_delete, maria ? null : 'SET NULL');
  assert.equal(byName(constraints, 'fk_catalog_hidden').reference.object, null);
  assert.deepEqual(byName(constraints, 'uq_tenant_code').columns.map(column => column.local), ['parent_tenant', 'code']);
  const check = byName(constraints, 'ck_catalog_amount');
  assert.equal(check.kind, 'CHECK');
  assert.match(check.expression.text, /amount.*>=\s*0/i);
  if (!maria) assert.equal(check.enforced, true);
  const parent = await read('catalog_parent', 'references', 'linked_db');
  assert.equal(parent.items.length, 1);
  assert.equal(parent.items[0].source.object.name, 'catalog_child');
  assert.deepEqual(parent.items[0].columns, foreign.columns);
  assert.equal(parent.items[0].on_delete, maria ? null : 'SET NULL');
  const self = await read('catalog_child', 'references');
  assert.deepEqual(self.items.map(item => item.name), ['fk_catalog_self']);
  assert.deepEqual((await read('catalog_parent', 'references', 'linked_db', 1)).items, []);

  const firstPage = await read('check_pages', 'constraints');
  assert.equal(firstPage.items.length, 100);
  assert.equal(firstPage.has_next, true);
  assert.equal(firstPage.items[0].name, 'chk_000');
  assert.equal(firstPage.items[99].name, 'chk_099');
  const secondPage = await read('check_pages', 'constraints', 'visible_db', 1);
  assert.deepEqual(secondPage.items.map(item => item.name), ['chk_100']);
  assert.equal(secondPage.has_next, false);

  const tableSql = (await read('orders`daily', 'definition')).definition;
  assert.equal(tableSql.truncated, false);
  assert.match(tableSql.text, /^CREATE TABLE \`orders\`\`daily\`/);
  const viewSql = (await read('order_view', 'definition')).definition;
  assert.match(viewSql.text, /VIEW .+order_view/i);
  await assert.rejects(read('private_definition_view', 'definition'), /SHOW VIEW/);
  await assert.rejects(read('hidden_table', 'definition', 'hidden_db'), /권한/);
}

async function verifyStructureControls(page, workspace, list) {
  const detail = workspace.getByRole('region', { name: 'MySQL 객체 상세' });
  await list.getByRole('button', { name: /catalog_child/ }).click();
  await detail.getByRole('button', { name: '인덱스', exact: true }).click();
  await detail.locator('summary').filter({ hasText: 'idx_catalog_prefix' }).click();
  const index = detail.getByRole('table', { name: 'idx_catalog_prefix 인덱스 구성' });
  await index.getByText('내림차순', { exact: true }).waitFor();
  await index.getByRole('cell', { name: '4', exact: true }).first().waitFor();

  await detail.getByRole('button', { name: '제약조건', exact: true }).click();
  const foreign = detail.locator('details').filter({ has: page.getByText('fk_catalog_parent', { exact: true }) });
  await foreign.locator('summary').click();
  await foreign.getByText(maria ? '현재 계정에 공개된 갱신·삭제 규칙이 없습니다.' : 'ON UPDATE CASCADE · ON DELETE SET NULL', { exact: true }).waitFor();
  await foreign.getByRole('button', { name: '구조 열기', exact: true }).click();
  await detail.getByRole('heading', { name: 'catalog_parent', exact: true }).waitFor();
  await detail.getByRole('button', { name: '들어오는 외래 키', exact: true }).click();
  await detail.locator('summary').filter({ hasText: 'fk_catalog_parent' }).click();
  await detail.getByRole('button', { name: '구조 열기', exact: true }).click();
  await detail.getByRole('heading', { name: 'catalog_child', exact: true }).waitFor();

  await detail.getByRole('button', { name: '생성 SQL', exact: true }).click();
  const definition = detail.getByRole('region', { name: 'MySQL 생성 SQL', exact: true });
  const sql = await definition.locator('pre').textContent();
  assert.match(sql, /CREATE TABLE/);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.catalogCopiedSql = text; } },
    });
  });
  try {
    await definition.getByRole('button', { name: 'SQL 복사', exact: true }).click();
    await definition.getByText('생성 SQL을 복사했습니다.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.catalogCopiedSql), sql);
  } finally {
    await page.evaluate(() => { delete navigator.clipboard; delete window.catalogCopiedSql; });
  }
  await definition.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
  const save = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
  const destination = path.join(root, 'catalog-child.sql');
  await save.getByLabel('새 SQL 파일 경로').fill(destination);
  await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
  await save.waitFor({ state: 'detached' });
  assert.equal(fs.readFileSync(destination, 'utf8'), sql);
}

async function verifyExports(command, id, profile) {
  const run = (source, file, format = 'json', requestId = randomUUID()) => command('export_mysql', {
    id, requestId, source,
    options: { destination: path.join(root, file), format, include_header: true, spreadsheet_safe: true },
  });
  const output = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const table = (name, clauses = { filters: [], sort: [], conjunction: 'all' }) => ({
    kind: 'table', database: 'visible_db', table: name, clauses,
  });
  const sql = (text, parameters = []) => ({ kind: 'sql', database: 'visible_db', sql: text, parameters });
  const trackedExport = randomUUID();
  const result = await run(table('sample_limit', {
    filters: [{ column: 'number', condition: { kind: 'ge', value: { kind: 'text', value: '5' } } }],
    sort: [{ column: 'number', direction: 'desc', nulls: 'default' }],
    conjunction: 'all',
  }), 'full-filtered.json', 'json', trackedExport);
  assert.equal(result.status, 'exported');
  assert.equal(result.report.rows, 60);
  assert.equal(result.report.audit_warning, null);
  assert.equal(result.report.size_bytes, fs.statSync(path.join(root, 'full-filtered.json')).size);
  assert.deepEqual(output('full-filtered.json').rows, Array.from({ length: 60 }, (_, i) => [String(64 - i)]));
  const event = (await command('list_audit_events', {})).events.find(item => item.correlation_id === trackedExport);
  assert.deepEqual([event.operation, event.profile_id, event.environment, event.object_name, event.affected_count],
    ['mysql.export.json', profile.id, 'PROD', null, 60]);

  await run(table('orders`daily'), 'typed-values.json');
  const typed = output('typed-values.json');
  assert.equal(typed.format, 'stackport.mysql-results');
  assert.equal(typed.version, 1);
  assert.equal(typed.columns[3].encoding, 'hex');
  assert.deepEqual(typed.rows[0], ['18446744073709551615', '한글', '123456789012345678901234.567890', '00FF21', null, '글'.repeat(190)]);

  await run(table('wide_filter'), 'wide.json');
  assert.equal(output('wide.json').columns.length, 129);
  assert.equal(output('wide.json').rows[1][128], '200');
  await run(sql("SELECT ? AS repeated, '' AS repeated", [{ kind: 'text', value: '내보낼 값' }]), 'duplicates.json');
  assert.deepEqual(output('duplicates.json').columns.map(column => column.name), ['repeated', 'repeated']);
  assert.deepEqual(output('duplicates.json').rows, [['내보낼 값', '']]);
  assert.equal((await run(sql('SELECT 1 AS empty_result WHERE 0'), 'empty.json')).report.rows, 0);
  assert.deepEqual(output('empty.json').columns.map(column => column.name), ['empty_result']);
  assert.deepEqual(output('empty.json').rows, []);

  const csv = await run(sql("SELECT ? AS formula, CAST('-1.250' AS DECIMAL(10,3)) AS exact_value, CAST(NULL AS CHAR) AS missing_value, '' AS empty_value, 0x00ff AS raw",
    [{ kind: 'text', value: '=1+1' }]), 'typed-values.csv', 'csv');
  assert.equal(csv.report.protected_fields, 1);
  assert.equal(fs.readFileSync(path.join(root, 'typed-values.csv'), 'utf8'),
    '"formula","exact_value","missing_value","empty_value","raw"\r\n' + `"'=1+1",-1.250,\\N,"","X'00FF'"\r\n`);
  await assert.rejects(run(sql('SELECT 1'), 'typed-values.csv', 'csv'), /같은 이름의 파일/);
  assert.ok(fs.readFileSync(path.join(root, 'typed-values.csv'), 'utf8').includes("-1.250"));
  await assert.rejects(run(sql('DELETE FROM sample_limit'), 'rejected.json'), /읽기 전용 SQL/);
  assert.equal(fs.existsSync(path.join(root, 'rejected.json')), false);

  const readProgress = requestId => command('mysql_export_progress', { id, requestId });
  const requestId = randomUUID();
  const pending = run(sql("SELECT number, REPEAT('x', 32768), SLEEP(0.15) FROM sample_limit"), 'cancelled.json', 'json', requestId);
  void pending.catch(() => {});
  let progress = null;
  for (let attempt = 0; attempt < 50; attempt++) {
    progress = await readProgress(requestId);
    if (progress > 0) break;
    await delay(100);
  }
  assert.ok(progress > 0 && progress < 65, 'export must write at least one row before cancellation');
  assert.equal(await command('cancel_mysql_sql', { id, requestId }), true);
  assert.deepEqual(await pending, { status: 'cancelled' });
  assert.equal(await readProgress(requestId), null);
  for (let attempt = 0; attempt < 25 && fs.readdirSync(root).some(name => name.startsWith('.stackport-json-')); attempt++) await delay(100);
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith('.stackport-json-')));
  assert.equal(fs.existsSync(path.join(root, 'cancelled.json')), false);
}

async function verifyDataGrid(command, id, profile) {
  const read = (table, grid) => command('mysql_table', { id, database: 'visible_db', table, includeRows: true, grid });
  const count = (clauses, table = 'grid_filter') => command('mysql_record_count', {
    id, database: 'visible_db', table, clauses, request: randomUUID(),
  });
  const clauses = (filters = [], sort = [], conjunction = 'all') => ({ filters, sort, conjunction });
  const atom = (value, kind = 'text') => ({ kind, value });
  const equal = (column, value) => ({ column, condition: { kind: 'eq', value: atom(value) } });
  const order = (column, direction = 'asc', nulls = 'default') => ({ column, direction, nulls });
  const result = (query, table = 'grid_filter', page = 0) => read(table, { page, clauses: query });
  const ids = data => data.rows.map(row => row[0].text);
  const last = '18446744073709551615';
  const previous = '18446744073709551614';
  const initial = await result(clauses());
  assert.equal(initial.stable_order, true);
  assert.deepEqual(ids(initial), [last, previous, '1']);
  assert.match(initial.query_sql, /ORDER BY sp_source\.\x60part\x60 ASC, sp_source\.\x60id\x60 ASC/);
  const second = await result(clauses(), 'sample_limit', 1);
  assert.equal(second.more_rows, false);
  assert.equal(await count(clauses(), 'sample_limit'), '65');
  assert.deepEqual(ids(second), Array.from({ length: 15 }, (_, index) => String(index + 50)));
  assert.equal((await result(clauses(), 'order_view')).stable_order, false);

  assert.deepEqual(ids(await result(clauses([equal('id', previous)]))), [previous]);
  assert.deepEqual(ids(await result(clauses([equal('amount', '123456789012345678901234.567890')]))), [last]);
  assert.deepEqual(ids(await result(clauses([equal('touched', '2024-02-29T12:30:00.125')]))), [last]);
  assert.deepEqual(ids(await result(clauses([equal('elapsed', '-100:01:00.250000')]))), [last]);
  assert.deepEqual(ids(await result(clauses([equal('weight', '10.25')]))), [previous]);
  assert.deepEqual(ids(await result(clauses([equal('ratio', '0.1')]))), [last]);
  const range = { column: 'booked', condition: { kind: 'between', from: atom('2024-02-29', 'date'), to: atom('2024-03-01', 'date') } };
  const literal = { column: 'tag`text', condition: { kind: 'contains', value: "_need'le" } };
  const expectedQuery = clauses([literal, range], [order('tag`text', 'desc', 'first')], 'any');
  const filtered = await result(expectedQuery);
  assert.deepEqual(ids(filtered), [last, previous]);
  assert.equal(await count(expectedQuery), String(filtered.rows.length));
  assert.equal(await count(clauses([literal, range])), '1');
  assert.equal(await count(clauses([equal('id', '0')])), '0');
  await assert.rejects(count(clauses([], [order('removed_column')])), /정렬/);
  assert.match(filtered.query_sql, /LOCATE\(\?, sp_source\.\x60tag\x60\x60text\x60\)/);
  assert.doesNotMatch(filtered.query_sql, /need'le|2024-03-01/);
  assert.deepEqual(ids(await result(clauses([literal, range]))), [previous]);
  assert.deepEqual(ids(await result(clauses([], [order('tag`text', 'asc', 'last'), order('id', 'desc')]))).slice(-1), [last]);
  const nullFilter = { column: 'tag`text', condition: { kind: 'is_null' } };
  assert.deepEqual(ids(await result(clauses([nullFilter]))), [last]);
  const wide = await result(clauses([equal('col_128', '200')], [order('col_128')]), 'wide_filter');
  assert.equal(wide.more_columns, true);
  assert.equal(wide.columns.length, 128);
  assert.deepEqual(ids(wide), ['2']);
  await assert.rejects(result(clauses([equal('booked', '2023-02-29')])), /날짜·시간/);
  await assert.rejects(result(clauses([equal('id', '2-no')])), /형식이나 범위/);
  await assert.rejects(result(clauses([equal('not_a_column', 'x')])), /표시되는 열/);
  assert.deepEqual(ids(await result(clauses([equal('tag`text', "' OR 1=1 -- ")]))), []);

  const target = { engine: 'mysql', profile_id: profile.id, revision: profile.revision, schema: 'visible_db', object: 'grid_filter' };
  await command('write_table_query_preset', { target, write: { kind: 'create', name: 'Filtered grid', clauses: expectedQuery } });
  const [saved] = await command('list_table_query_presets', { target });
  assert.deepEqual(await command('read_table_query_preset', { target, id: saved.id, revision: saved.revision }), expectedQuery);
  assert.deepEqual(await command('list_table_query_presets', { target: { ...target, object: 'wide_filter' } }), []);
}

async function verifyGridControls(page, workspace, list) {
  const detail = workspace.getByRole('region', { name: 'MySQL 객체 상세' });
  const grid = detail.getByRole('table', { name: 'MySQL 데이터 미리보기', exact: true });
  await list.getByRole('button', { name: /sample_limit/ }).click();
  await detail.getByRole('button', { name: '데이터 미리보기' }).click();
  const pager = detail.getByRole('group', { name: '데이터 페이지' });
  await grid.getByRole('cell', { name: '49', exact: true }).waitFor();
  await pager.getByRole('button', { name: '다음' }).click();
  await grid.getByRole('cell', { name: '64', exact: true }).waitFor();
  assert.equal(await pager.getByRole('button', { name: '다음' }).isDisabled(), true);

  await detail.getByText('필터 및 정렬', { exact: true }).click();
  await detail.getByRole('button', { name: '조건 추가' }).click();
  await detail.getByLabel('필터 1 연산자').selectOption('ge');
  await detail.getByLabel('필터 1 값', { exact: true }).fill('63');
  await detail.getByRole('button', { name: '정렬 열 추가' }).click();
  await detail.getByLabel('정렬 1 방향').selectOption('desc');
  await detail.getByRole('button', { name: '적용', exact: true }).click();
  await detail.getByText('1–2행', { exact: true }).waitFor();
  assert.deepEqual(await grid.getByRole('columnheader').allTextContents(), ['number', '작업']);
  assert.deepEqual(await grid.locator('tbody tr > td:first-child').allTextContents(), ['64', '63']);
  await detail.getByText('조회 SQL', { exact: true }).click();
  assert.match(await detail.locator('.table-query-sql code').textContent(), /WHERE.+CAST\(\?/);
  await detail.getByRole('button', { name: '결과 내보내기' }).click();
  await saveJsonFromDialog(page, 'filtered-ui.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'filtered-ui.json'), 'utf8')).rows, [['64'], ['63']]);
  await detail.getByRole('button', { name: '초기화', exact: true }).click();
  await grid.getByRole('cell', { name: '0', exact: true }).waitFor();

  await list.getByRole('button', { name: /grid_filter/ }).click();
  await detail.getByRole('button', { name: '데이터 미리보기' }).click();
  await detail.getByText('필터 및 정렬', { exact: true }).click();
  await detail.getByRole('button', { name: '저장된 조건' }).click();
  const preset = page.getByRole('dialog', { name: '저장된 조회 조건', exact: true });
  const selected = preset.getByRole('combobox');
  await selected.selectOption({ label: 'Filtered grid' });
  await preset.getByRole('button', { name: '적용', exact: true }).click();
  await preset.waitFor({ state: 'detached' });
  await detail.getByText('1–2행', { exact: true }).waitFor();
  assert.equal(await grid.getByRole('row').count(), 3);
}

async function verifySql(command, id, port) {
  const run = (sql, parameters = [], requestId = randomUUID()) => command('run_mysql_sql', {
    id, requestId, database: 'visible_db', sql, parameters,
  });
  const count = sql => command('mysql_sql_parameters', { id, sql });
  const cancel = requestId => command('cancel_mysql_sql', { id, requestId });
  assert.equal(await count("# ?\n SELECT '?' AS literal, ? AS bound; -- ?"), 1);
  for (const sql of [
    'DELETE FROM sample_limit', 'SELECT 1; SELECT 2', 'SELECT 1 INTO @value',
    'SELECT * FROM sample_limit FOR UPDATE', 'SELECT GET_LOCK(\'fixture\', 0)',
    'SELECT /*!80000 1 */ 2', 'SELECT /*M! 1 */ 2', 'WITH cte AS (SELECT 1) DELETE FROM sample_limit',
  ]) await assert.rejects(run(sql));
  await assert.rejects(run('SELECT ?'), /매개변수 개수/);
  await assert.rejects(run('SELECT ? AS n', [{ kind: 'integer', value: '18446744073709551616' }]), /64비트/);
  await assert.rejects(run('SELECT FROM hidden_error_detail'), error => /SQL 구문/.test(String(error)) && !String(error).includes('hidden_error_detail'));

  const params = [{ kind: 'integer', value: '18446744073709551615' }, { kind: 'text', value: '문자열 매개변수' }, { kind: 'null' }, { kind: 'real', value: '0.125' }];
  const result = await run('WITH x AS (SELECT CAST(? AS UNSIGNED) AS target) SELECT o.id, o.title, o.exact_value, o.payload, ? AS label, ? AS empty_value, ? AS real_value FROM `orders``daily` o JOIN x ON x.target=o.id', params);
  assert.deepEqual(result.columns.map(column => column.name), ['id', 'title', 'exact_value', 'payload', 'label', 'empty_value', 'real_value']);
  assert.deepEqual(result.rows[0].map(cell => cell?.text ?? null), ['18446744073709551615', '한글', '123456789012345678901234.567890', '00ff21', '문자열 매개변수', null, '0.125']);
  assert.equal(result.rows[0][3].encoding, 'hex');
  assert.equal(result.more_rows, false);
  const readOnly = await run(maria ? 'SELECT @@SESSION.tx_read_only AS enabled' : 'SELECT @@SESSION.transaction_read_only AS enabled');
  assert.equal(readOnly.rows[0][0].text, '1');
  assert.ok((await run('SHOW TABLES')).rows.some(row => row[0].text === 'order_view'));
  assert.ok((await run('DESCRIBE `orders``daily`')).rows.some(row => row[0].text === 'payload'));
  assert.ok((await run('EXPLAIN SELECT * FROM sample_limit')).rows.length > 0);
  const cap = await run('SELECT number FROM sample_limit ORDER BY number');
  assert.equal(cap.rows.length, 50);
  assert.equal(cap.rows[49][0].text, '49');
  assert.equal(cap.more_rows, true);

  const requestId = randomUUID();
  const pending = run('SELECT SLEEP(10) AS cancellation_fixture', [], requestId);
  void pending.catch(() => {});
  let executing = false;
  for (let attempt = 0; attempt < 35; attempt++) {
    if (admin(port, "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER='catalog_reader' AND INFO LIKE '%cancellation_fixture%';").trim() === '1') {
      executing = true;
      break;
    }
    await delay(100);
  }
  assert.equal(executing, true);
  assert.equal(await cancel(randomUUID()), false);
  assert.equal(await cancel(requestId), true);
  await assert.rejects(pending, /서버의 실행 중단 여부는 확인되지 않았습니다/);
  assert.equal((await run('SELECT 7 AS after_stop')).rows[0][0].text, '7');
  await assert.rejects(run('SELECT SLEEP(30) AS timeout_fixture'), /조회 시간이 초과되었습니다/);
  assert.equal((await run('SELECT 8 AS after_timeout')).rows[0][0].text, '8');
  assert.ok((await command('mysql_databases', { id, search: 'visible', page: 0 })).items.includes('visible_db'));
}

async function verifyPlanCapabilities(page, workspace, command, profile, port, connectWorkspace) {
  const named = name => ({ name, exact: true });
  const button = (parent, name) => parent.getByRole('button', named(name));
  const open = () => command('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  const format = maria ? 'mariadb_json' : 'tree';
  const version = admin(port, 'SELECT VERSION();').trim();
  const counter = name => {
    const value = admin(port, "SHOW GLOBAL STATUS LIKE '" + name + "';").trim().split('\t')[1];
    assert.match(value, /^\d+$/);
    return Number(value);
  };
  const executed = () => counter('Com_stmt_execute');
  if (!maria) {
    // Keep a reproducible sample for the Rust fallback decoder even on a server that prefers TREE.
    const sql = 'EXPLAIN FORMAT=JSON SELECT number FROM sample_limit WHERE number BETWEEN 3 AND 31 ORDER BY number DESC LIMIT 7';
    const sample = run(client, ['--no-defaults', '--protocol=TCP', '-h', 'localhost', '-P', String(port),
      '-u', 'catalog_reader', '--ssl-mode=VERIFY_IDENTITY', '--ssl-ca=' + path.join(root, 'ca.pem'),
      '--batch', '--raw', '--skip-column-names', '--database=visible_db', '--execute=' + sql],
      { env: { ...process.env, MYSQL_PWD: secret } });
    const document = JSON.parse(sample);
    assert.ok(document.query_block && sample.includes('sample_limit'));
    fs.writeFileSync(path.join(root, 'mysql-estimate.json'), JSON.stringify(document, null, 2) + '\n');
  }
  // The disposable loopback server can still answer text queries while PREPARE is unavailable.
  async function withoutPreparation(login) {
    const limit = admin(port, 'SELECT @@GLOBAL.max_prepared_stmt_count;').trim();
    assert.match(limit, /^[1-9]\d*$/);
    admin(port, 'SET GLOBAL max_prepared_stmt_count=0;');
    try { return await login(); }
    finally { admin(port, 'SET GLOBAL max_prepared_stmt_count=' + limit + ';'); }
  }

  const beforeLogin = executed();
  const openStatements = counter('Prepared_stmt_count');
  const ready = await open();
  try {
    assert.equal(ready.engine, engine);
    assert.equal(ready.version, version);
    assert.equal(ready.capabilities.estimate, format);
    assert.equal(ready.capabilities.analyze, format);
    assert.equal(executed(), beforeLogin, 'A capability probe must never execute a prepared statement');
    assert.equal(counter('Prepared_stmt_count'), openStatements, 'Negotiation must release every probe statement');
    const limited = await withoutPreparation(open);
    try {
      assert.equal(limited.capabilities.estimate, null);
      assert.equal(limited.capabilities.analyze, null);
      // Even after server recovery this session must reject plans before dispatching user SQL.
      const query = { id: limited.id, database: 'visible_db', parameters: [], sql: 'SELECT 17 AS recovered' };
      const beforeRejected = executed();
      for (const analyzed of [false, true]) {
        await assert.rejects(command('mysql_sql_plan', { ...query, requestId: randomUUID(), analyzed }),
          analyzed ? /실행 분석 지원을 확인하지 못했습니다/ : /실행 계획 지원을 확인하지 못했습니다/);
      }
      assert.equal(executed(), beforeRejected);
      const result = await command('run_mysql_sql', { ...query, requestId: randomUUID() });
      assert.equal(result.rows[0][0].text, '17');
      assert.ok(executed() > beforeRejected);
      // One failed negotiation must not change a different open session.
      for (const analyzed of [false, true]) {
        const plan = await command('mysql_sql_plan', { ...query, id: ready.id, requestId: randomUUID(), analyzed,
          sql: 'SELECT number FROM sample_limit WHERE number BETWEEN 3 AND 31 LIMIT 7' });
        assert.equal(plan.analyzed, analyzed);
        assert.ok(plan.steps.some(step => step.relation === 'sample_limit'));
        assert.equal(plan.steps.some(step => step.actual_rows !== null), analyzed);
      }
    } finally { await command('close_mysql', { id: limited.id }); }
  } finally { await command('close_mysql', { id: ready.id }); }

  const info = button(workspace, '실행 계획 지원 정보');
  const support = page.getByRole('dialog', named('실행 계획 지원 정보'));
  const editor = workspace.getByRole('region', named('MySQL SQL 편집기'));
  const input = editor.getByRole('textbox', named('MySQL SQL 문장'));
  const estimate = button(editor, '실행 계획');
  const analyze = button(editor, '실행 분석');
  for (const available of [false, true]) {
    if (available) await connectWorkspace();
    else await withoutPreparation(connectWorkspace);
    await info.click();
    await support.getByText(engine, { exact: true }).waitFor();
    await support.getByText(version, { exact: true }).waitFor();
    if (available) {
      for (const prefix of maria ? ['EXPLAIN FORMAT=JSON', 'ANALYZE FORMAT=JSON'] : ['EXPLAIN FORMAT=TREE', 'EXPLAIN ANALYZE FORMAT=TREE']) {
        await support.getByText(prefix, { exact: true }).waitFor();
      }
    } else assert.equal(await support.getByText('확인 불가', { exact: true }).count(), 2);
    assert.ok(await support.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await support.screenshot({ path: path.join(root, engine + (available ? '-support.png' : '-unavailable.png')) });
    await page.keyboard.press('Escape');
    await support.waitFor({ state: 'detached' });
    await button(workspace, 'SQL 편집기').click();
    await input.fill('SELECT number FROM sample_limit WHERE number BETWEEN 3 AND 31 LIMIT 7;');
    assert.equal(await estimate.isEnabled(), available);
    assert.equal(await analyze.isEnabled(), available);
    if (available) {
      await estimate.click();
      const plan = editor.getByRole('region', named('MySQL 실행 계획'));
      await plan.getByText('예상 실행 계획', { exact: true }).waitFor();
      await plan.getByText('sample_limit · PRIMARY', { exact: true }).waitFor();
      const confirm = page.getByRole('dialog', named('MySQL 실행 분석'));
      await analyze.click();
      await button(confirm, '취소').click();
      await confirm.waitFor({ state: 'detached' });
      assert.equal(await plan.getByRole('columnheader', named('실제 행 / 회')).count(), 0);
      await analyze.click();
      await button(confirm, '분석 실행').click();
      await plan.getByRole('columnheader', named('실제 행 / 회')).waitFor();
    } else {
      await editor.getByText(/지원 여부를 확인할 수 없습니다/).waitFor();
      await input.fill('SELECT 29 AS normal_query;');
      await button(editor, '문장 실행').click();
      await editor.getByRole('table', named('MySQL SQL 결과 표')).getByText('29', { exact: true }).waitFor();
    }
    await button(workspace, 'MySQL 연결 끊기').click();
    await info.waitFor({ state: 'detached' });
  }
}

async function verifyPlans(command, id) {
  const plan = (sql, analyzed, parameters = [], requestId = randomUUID()) => command('mysql_sql_plan', {
    id, requestId, database: 'visible_db', sql, analyzed, parameters,
  });
  const source = '-- 계획 대상\nSELECT number FROM sample_limit WHERE number BETWEEN ? AND 31 ORDER BY number DESC LIMIT 7;';
  const params = [{ kind: 'integer', value: '3' }];
  const estimated = await plan(source, false, params);
  assert.equal(estimated.analyzed, false);
  assert.equal(estimated.time_per_loop, !maria);
  assert.ok(estimated.steps.some(step => step.relation === 'sample_limit' && step.index === 'PRIMARY'));
  assert.ok(estimated.steps.some(step => step.depth > 0 && step.estimated_rows !== null));
  assert.equal(estimated.steps.some(step => step.actual_rows !== null), false);
  const measured = await plan(source, true, params);
  assert.equal(measured.analyzed, true);
  assert.ok(measured.steps.some(step => step.actual_rows >= 7 && step.loops > 0 && step.time_ms !== null));
  const sensitive = await plan("SELECT number FROM sample_limit WHERE CAST(number AS CHAR) = ?", false,
    [{ kind: 'text', value: 'hidden-plan-fixture' }]);
  assert.doesNotMatch(JSON.stringify(sensitive), /hidden-plan-fixture|CAST\(number/);
  await assert.rejects(plan("SHOW TABLES", false), /SELECT/);
  await assert.rejects(plan("DELETE FROM sample_limit", true), /SELECT/);
  await assert.rejects(plan("SELECT 1; SELECT 2", true), /한 번에 한 문장/);
  await assert.rejects(plan("SELECT 1 INTO OUTFILE 'fixture.txt'", true), /파일 입출력/);
  await assert.rejects(plan(source, false), /매개변수 개수/);

  const requestId = randomUUID();
  const interrupted = assert.rejects(plan('SELECT number FROM sample_limit WHERE SLEEP(10) = 0 LIMIT 1', true, [], requestId), /요청을 중단했습니다/);
  let stopped = false;
  for (let attempt = 0; attempt < 35 && !stopped; attempt++) {
    await delay(120);
    stopped = await command('cancel_mysql_sql', { id, requestId });
  }
  assert.ok(stopped);
  await interrupted;
  assert.ok((await plan(source, false, params)).steps.length > 0);
}

async function verifyScript(command, writer, reader, port) {
  const document = { kind: 'document' };
  const config = { database: 'script_db', autocommit: false, confirmation: 'PROD', parameters: [] };
  const run = (sql, overrides = {}, requestId = randomUUID(), id = writer) =>
    command('run_mysql_script', { id, requestId, input: { sql, scope: document, ...config, ...overrides } });
  await assert.rejects(run('INSERT INTO script_rows VALUES (99);', { confirmation: '' }), /PROD/);
  const denied = await run('INSERT INTO visible_db.sample_limit(number) VALUES (9999);', { database: 'visible_db' }, randomUUID(), reader);
  assert.equal(denied.status, 'failed');
  assert.ok([1044, 1142].includes(denied.error.code));
  assert.equal(denied.error.line, 1);

  const sql = `-- 한글 주석
DELIMITER $$
CREATE PROCEDURE script_sets()
BEGIN
  SELECT '첫 번째;';
  SELECT '두 번째;';
END$$
DELIMITER ;
START TRANSACTION;
INSERT INTO script_rows VALUES (?);
SAVEPOINT item;
INSERT INTO script_rows VALUES (102);
ROLLBACK TO SAVEPOINT item;
COMMIT;
INSERT INTO script_rows VALUES (103);
CALL script_sets();`;
  const requestId = randomUUID();
  assert.equal(await command('mysql_script_parameters', { id: writer, sql, scope: document }), 1);
  const response = await run(sql, { parameters: [{ kind: 'integer', value: '101' }] }, requestId);
  assert.equal(response.status, 'succeeded', JSON.stringify(response.error));
  assert.equal(response.transaction, 'cleanup_confirmed');
  assert.deepEqual(response.statements.map(statement => statement.line), [3, 9, 10, 11, 12, 13, 14, 15, 16]);
  assert.equal(response.statements[2].sets[0].affected_rows, 1);
  assert.deepEqual(response.statements.at(-1).sets.filter(set => set.columns.length).map(set => set.rows[0][0].text), ['첫 번째;', '두 번째;']);
  assert.equal(admin(port, 'SELECT id FROM script_db.script_rows ORDER BY id;').trim(), '101');
  const audit = (await command('list_audit_events', {})).events.find(event => event.correlation_id === requestId);
  assert.deepEqual([audit.operation, audit.outcome, audit.policy], ['mysql.sql.script', 'succeeded', 'mysql-script-prod-confirmed']);
  assert.doesNotMatch(JSON.stringify(audit), /script_rows|SELECT|첫 번째/);

  const scoped = "SELECT '한글';\nSELECT ? AS target;\nINSERT INTO script_rows VALUES (99);";
  const start = Buffer.byteLength(scoped.slice(0, scoped.indexOf('SELECT ?')));
  const end = start + Buffer.byteLength('SELECT ? AS target;');
  for (const scope of [{ kind: 'current', cursor_byte: start + 7 }, { kind: 'selection', start_byte: start, end_byte: end }]) {
    const selected = await run(scoped, { scope, parameters: [{ kind: 'text', value: '선택값' }], autocommit: true });
    assert.equal(selected.status, 'succeeded', JSON.stringify(selected.error));
    assert.equal(selected.statements.length, 1);
    assert.equal(selected.statements[0].line, 2);
    assert.equal(selected.statements[0].sets[0].rows[0][0].text, '선택값');
  }
  const failed = await run('INSERT INTO script_rows VALUES (105);\nSELECT invalid_sql_column;\nCOMMIT;');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.line, 2);
  assert.equal(failed.error.code, 1054);
  assert.equal(failed.statements.length, 1);
  assert.equal(failed.transaction, 'cleanup_confirmed');

  const partial = await run(`DELIMITER //
CREATE PROCEDURE script_partial()
BEGIN
  SELECT 'retained first result';
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture error';
END//
DELIMITER ;
CALL script_partial();
COMMIT;`);
  assert.equal(partial.status, 'failed');
  assert.equal(partial.error.sql_state, '45000');
  assert.equal(partial.statements.length, 2);
  assert.equal(partial.statements.at(-1).sets[0].rows[0][0].text, 'retained first result');

  const stopId = randomUUID();
  const query = 'SELECT id FROM script_rows WHERE SLEEP(12) = 0 /* cancel-script-fixture */';
  const running = run(`INSERT INTO script_rows VALUES (106);\n${query};\nCOMMIT;`, {}, stopId);
  let active = false;
  for (let attempt = 0; attempt < 40 && !active; attempt++) {
    active = Number(admin(port, "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'script_writer' AND INFO LIKE '%cancel-script-fixture%';")) > 0;
    if (!active) await delay(100);
  }
  assert.ok(active, 'Script query must reach the fixture server before cancellation.');
  assert.equal(await command('cancel_mysql_sql', { id: writer, requestId: stopId }), true);
  const stopped = await running;
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.server_interrupted, true, JSON.stringify(stopped));
  assert.equal(stopped.transaction, 'cleanup_confirmed');
  assert.equal(admin(port, 'SELECT id FROM script_db.script_rows ORDER BY id;').trim(), '101');

  const limit = maria
    ? 'SET STATEMENT max_statement_time = 0.1 FOR SELECT id FROM script_rows WHERE SLEEP(8) = 0'
    : 'SELECT /*+ MAX_EXECUTION_TIME(100) */ id FROM script_rows WHERE SLEEP(8) = 0';
  const timed = await run(`INSERT INTO script_rows VALUES (107);\n${limit};\nCOMMIT;`);
  assert.equal(timed.status, 'timed_out', JSON.stringify(timed));
  assert.equal(timed.server_interrupted, true);
  assert.equal(timed.transaction, 'cleanup_confirmed');
  assert.equal(admin(port, 'SELECT id FROM script_db.script_rows ORDER BY id;').trim(), '101');
}

async function saveJsonFromDialog(page, output) {
  const dialog = page.getByRole('dialog', { name: '결과 내보내기', exact: true });
  await dialog.getByRole('combobox').selectOption('JSON');
  await dialog.getByRole('textbox', { name: '새 JSON 파일 경로' }).fill(path.join(root, output));
  await dialog.getByRole('button', { name: 'JSON 저장', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
}

async function verifySqlEditor(page, workspace) {
  const toggle = workspace.getByRole('button', { name: 'SQL 편집기', exact: true });
  await toggle.click();
  await verifySqlDocumentTabs(page, workspace, 'MySQL SQL 문장');
  const editor = workspace.getByRole('region', { name: 'MySQL SQL 편집기', exact: true });
  const input = editor.getByRole('textbox', { name: 'MySQL SQL 문장', exact: true });
  const result = editor.getByRole('table', { name: 'MySQL SQL 결과 표', exact: true });
  await input.fill('SELECT ? AS bound_value;');
  await editor.getByRole('button', { name: '문장 실행', exact: true }).click();
  await editor.getByRole('heading', { name: 'SQL 매개변수', exact: true }).waitFor();
  const parameter = editor.getByLabel('매개변수 1 값');
  await parameter.fill('bound-ui-fixture');
  await editor.getByLabel('값 숨기기').check();
  assert.equal(await parameter.getAttribute('type'), 'password');
  const sets = await saveDefaultSet(editor, 'MySQL 읽기 기본값');
  await editor.getByRole('button', { name: '바인딩하고 실행', exact: true }).click();
  await result.getByText('bound-ui-fixture', { exact: true }).waitFor();
  await input.fill('SELECT 404 AS unsaved_query;');
  await editor.getByRole('button', { name: '결과 내보내기', exact: true }).click();
  await editor.getByRole('heading', { name: '내보내기 매개변수 다시 입력' }).waitFor();
  await sets.getByText('숨김 값은 다시 입력하세요.', { exact: true }).waitFor();
  assert.equal(await parameter.inputValue(), '');
  assert.equal(await parameter.getAttribute('type'), 'password');
  assert.equal(await editor.getByRole('button', { name: '파일 설정', exact: true }).isEnabled(), false);
  await parameter.fill('exported-ui-fixture');
  await editor.getByRole('button', { name: '파일 설정', exact: true }).click();
  await saveJsonFromDialog(page, 'sql-ui.json');
  const exported = JSON.parse(fs.readFileSync(path.join(root, 'sql-ui.json'), 'utf8'));
  assert.equal(exported.columns[0].name, 'bound_value');
  assert.deepEqual(exported.rows, [['exported-ui-fixture']]);
  const selectedSql = "SELECT 'not-selected';\nSELECT 'selected-query' AS selection_value;";
  await input.fill(selectedSql);
  await input.press('Control+End');
  await input.press('Home');
  await input.press('Shift+End');
  await editor.getByRole('button', { name: '선택 실행', exact: true }).click();
  await result.getByText('selected-query', { exact: true }).waitFor();
  await toggle.click();
  await toggle.click();
  assert.equal(await input.inputValue(), selectedSql);
  await result.getByText('selected-query', { exact: true }).waitFor();
  await input.fill('SELECT ignored;\nSELECT number FROM sample_limit WHERE number BETWEEN 3 AND 31 LIMIT 7;');
  await input.press('Control+End');
  await input.press('Home');
  await input.press('Shift+End');
  await editor.getByRole('button', { name: '실행 계획', exact: true }).click();
  const plan = editor.getByRole('region', { name: 'MySQL 실행 계획', exact: true });
  await plan.getByText('예상 실행 계획', { exact: true }).waitFor();
  await plan.getByRole('table', { name: 'MySQL 실행 단계' }).getByText('sample_limit · PRIMARY', { exact: true }).waitFor();
  await plan.getByRole('button', { name: '텍스트', exact: true }).click();
  assert.match(await plan.getByLabel('MySQL 계획 텍스트').textContent(), /예상/);
  await editor.getByRole('button', { name: '데이터 결과', exact: true }).click();
  await result.getByText('selected-query', { exact: true }).waitFor();

  await input.fill('SELECT number FROM sample_limit WHERE number BETWEEN ? AND 31 LIMIT 7;');
  await editor.getByRole('button', { name: '실행 분석', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'MySQL 실행 분석', exact: true });
  await confirm.getByRole('button', { name: '취소', exact: true }).click();
  await result.getByText('selected-query', { exact: true }).waitFor();
  await editor.getByRole('button', { name: '실행 분석', exact: true }).click();
  await confirm.getByRole('button', { name: '분석 실행', exact: true }).click();
  await editor.getByRole('heading', { name: '실행 분석 매개변수', exact: true }).waitFor();
  await editor.getByLabel('타입').selectOption('integer');
  await parameter.fill('3');
  await editor.getByRole('button', { name: '바인딩하고 실행', exact: true }).click();
  await plan.getByRole('columnheader', { name: '실제 행 / 회' }).waitFor();

  await editor.getByRole('button', { name: 'SQL 스크립트', exact: true }).click();
  await editor.getByLabel('자동 커밋', { exact: true }).uncheck();
  const production = page.getByRole('dialog', { name: '운영 스크립트 실행', exact: true });
  const proceed = production.getByRole('button', { name: '계속', exact: true });
  await input.fill("SELECT 'WHERE';\nUPDATE sample_limit SET number = 1;");
  await editor.getByRole('button', { name: '전체 실행', exact: true }).click();
  await production.getByRole('list', { name: '변경 가능성이 있는 SQL' })
    .getByText('2줄 · UPDATE', { exact: true }).waitFor();
  await production.getByRole('button', { name: '취소', exact: true }).click();
  await production.waitFor({ state: 'detached' });
  await optInToSqlHistory(page, workspace);
  await input.fill("SELECT '스크립트 첫 결과';\nSELECT ? AS next_result;");
  const openScriptBindings = async () => {
    await editor.getByRole('button', { name: '전체 실행', exact: true }).click();
    await production.waitFor();
    assert.equal(await proceed.isDisabled(), true);
    await production.getByLabel('운영 환경 확인').fill('PROD');
    await proceed.click();
  };
  await openScriptBindings();
  await parameter.fill('스크립트 다음 결과');
  await saveDefaultSet(editor, 'MySQL 스크립트 기본값');
  await editor.getByRole('button', { name: '취소', exact: true }).click();
  await openScriptBindings();
  await sets.getByText('매개변수 세트를 불러왔습니다.', { exact: true }).waitFor();
  assert.equal(await parameter.inputValue(), '스크립트 다음 결과');
  await editor.getByRole('button', { name: '바인딩하고 실행', exact: true }).click();
  const scriptResult = editor.getByRole('region', { name: 'MySQL 스크립트 결과', exact: true });
  const scriptGrid = scriptResult.getByRole('table', { name: 'MySQL 스크립트 결과 표', exact: true });
  await scriptGrid.getByRole('cell', { name: '스크립트 첫 결과', exact: true }).waitFor();
  await scriptResult.getByRole('status').filter({ hasText: '결과를 받은 문장 2개' }).waitFor();
  await scriptResult.getByRole('combobox').selectOption('1');
  await scriptGrid.getByRole('cell', { name: '스크립트 다음 결과', exact: true }).waitFor();
  await workspace.getByRole('button', { name: '최근 SQL', exact: true }).click();
  const history = page.getByRole('dialog', { name: '최근 SQL', exact: true });
  await history.getByRole('button', { name: 'SQL 원문 표시', exact: true }).click();
  assert.equal(await history.getByLabel('실행한 SQL 원문', { exact: true }).textContent(),
    "SELECT '스크립트 첫 결과';\nSELECT ? AS next_result;");
  await history.getByRole('button', { name: '닫기', exact: true }).click();
  await history.waitFor({ state: 'detached' });
  await editor.getByRole('button', { name: '읽기 전용 조회', exact: true }).click();
  await plan.getByRole('columnheader', { name: '실제 행 / 회' }).waitFor();
  await toggle.click();
}

async function verifyBackupPlan(page, server) {
  const password = 'fixture-scheduled-backup-password';
  admin(server.port, `
    CREATE DATABASE plan_fixture CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
    CREATE TABLE plan_fixture.sample (id INT PRIMARY KEY, payload VARBINARY(8)) ENGINE=InnoDB;
    INSERT INTO plan_fixture.sample VALUES (17,0x00faff);
    CREATE USER 'plan_user'@'%' IDENTIFIED BY '${password}' REQUIRE X509;
    GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON plan_fixture.* TO 'plan_user'@'%';
    ${maria ? "GRANT SELECT ON mysql.proc TO 'plan_user'@'%';" : "GRANT SHOW_ROUTINE ON *.* TO 'plan_user'@'%';"}
  `);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: engine + ' 백업 계획 검증' });
  const input = { name: '예약 백업 검증', host: 'localhost', port: server.port, database: 'plan_fixture',
    username: 'plan_user', environment: 'PROD', tls: true, ca_path: server.ca,
    client_certificate_path: server.clientCertificate, client_key_path: server.clientKey };
  let profile = await command('create_mysql_profile', { projectId: project.id, input });
  const backupFolder = path.join(root, 'archives');
  fs.mkdirSync(backupFolder);
  const login = () => command('open_mysql', { profileId: profile.id, revision: profile.revision,
    password, confirmation: 'PROD', rememberPassword: true });
  const state = () => command('mysql_backup_plan', { profileId: profile.id });
  const named = label => ({ name: label, exact: true });
  const planArgs = () => ({ profileId: profile.id, profileRevision: profile.revision, confirmation: 'PROD', tools: binaryDir });
  const planInput = { revision: null, directory: backupFolder, prefix: 'fixture', file_name_template: '{engine}-{prefix}-{trigger}',
    interval_minutes: null, retention_days: 7, retry_limit: 0, timeout_seconds: 60, next_at: null };

  try {
    await assert.rejects(command('save_mysql_backup_plan', { ...planArgs(), input: planInput }), /Windows 자격 증명/);
    const opened = await login();
    assert.equal(opened.credential_warning, null);
    await command('close_mysql', { id: opened.id });
    await assert.rejects(command('save_mysql_backup_plan', { ...planArgs(), input: planInput, confirmation: '' }), /PROD/);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await page.getByRole('button', named('MySQL 예약 백업 검증 열기')).click();
    const workspace = page.getByRole('region', named('MySQL 작업 공간'));
    await workspace.getByRole('button', named('백업 계획')).click();
    const dialog = page.getByRole('dialog', named('MySQL · MariaDB 백업 계획'));
    const confirm = dialog.getByLabel('운영 백업 확인 (PROD 입력)', { exact: true });
    await dialog.getByLabel('백업 도구 폴더').fill(binaryDir);
    await dialog.getByLabel('저장 폴더').fill(backupFolder);
    await dialog.getByLabel('파일 이름 접두어').fill(planInput.prefix);
    await dialog.getByLabel('파일 이름 규칙').fill(planInput.file_name_template);
    await dialog.getByRole('checkbox', named('예약 실행')).uncheck();
    await dialog.getByRole('button', named('이름 미리보기')).click();
    assert.match(await dialog.getByLabel('백업 파일 이름 미리보기').textContent(), /^mysql-fixture-manual-.+\.sql$/);
    await confirm.fill('PROD');
    await dialog.getByRole('button', named('계획 검증')).click();
    const validation = dialog.getByRole('region', named('백업 계획 검증 결과'));
    await validation.getByText(/덤프 도구/).waitFor();
    assert.equal(await validation.getByText('실패', { exact: true }).count(), 0);
    await dialog.getByRole('button', named('계획 저장')).click();
    await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
    await confirm.fill('PROD');
    await dialog.getByRole('button', named('지금 백업')).click();
    await dialog.getByText('백업을 만들고 무결성을 확인했습니다.', { exact: true }).waitFor();

    const saved = await state();
    const manual = saved.runs.find(run => run.trigger_kind === 'manual');
    assert.equal(manual.status, 'succeeded');
    assert.match(path.basename(manual.path), /^mysql-fixture-manual-.+\.sql$/);
    await command('verify_sqlite_backup_file', { profileId: profile.id, runId: manual.id });
    const start = Math.floor(Date.now() / 1000) + 7;
    await command('save_mysql_backup_plan', { ...planArgs(), input: { ...planInput, revision: saved.plan.revision, next_at: start } });
    let scheduled;
    const deadline = Date.now() + 30_000;
    while (!scheduled && Date.now() < deadline) {
      const snapshot = await state();
      scheduled = snapshot.runs.find(run => run.trigger_kind === 'scheduled' && run.status !== 'running');
      if (!scheduled) await delay(300);
    }
    assert.ok(scheduled, 'Scheduled backup did not reach a terminal status.');
    assert.equal(scheduled.status, 'succeeded', scheduled.message);
    assert.equal(scheduled.scheduled_at, start);
    assert.match(path.basename(scheduled.path), /^mysql-fixture-scheduled-.+\.sql$/);
    const archive = fs.readFileSync(scheduled.path);
    assert.equal(scheduled.size_bytes, archive.length);
    assert.equal(scheduled.artifact.sha256, createHash('sha256').update(archive).digest('hex'));
    assert.ok(scheduled.expires_at >= scheduled.finished_at + 7 * 86400);
    const { entries } = await command('list_backup_history', { filter: { project_id: project.id }, before: null });
    assert.ok(entries.some(run => run.id === scheduled.id && run.engine === 'MySQL · MariaDB' && run.profile_name === input.name));

    await dialog.getByRole('button', named('닫기')).click();
    await page.getByRole('button', named('작업 기록')).click();
    await page.getByRole('button', named('백업 실행')).click();
    const history = page.getByRole('region', named('백업 실행 기록'));
    const entry = history.getByRole('listitem').filter({ hasText: 'MySQL · MariaDB · 예약 실행' });
    await entry.getByRole('button', named('백업 계획 열기')).click();
    await dialog.getByLabel('백업 도구 폴더').waitFor();
    assert.equal(path.normalize(await dialog.getByLabel('백업 도구 폴더').inputValue()), path.normalize(binaryDir));
    await dialog.getByRole('button', named('닫기')).click();

    const { DatabaseSync } = require('node:sqlite');
    const metadata = new DatabaseSync(path.join(process.env.STACKPORT_DATA_DIR, 'workspace.sqlite'));
    try { metadata.prepare('UPDATE backup_runs SET expires_at=0 WHERE id=?').run(manual.id); }
    finally { metadata.close(); }
    const removal = await command('preview_sqlite_backup_removal', { profileId: profile.id, runId: manual.id });
    assert.equal(removal.sha256, manual.artifact.sha256);
    const removed = await command('remove_sqlite_backup_file', { token: removal.token, confirmed: true });
    assert.equal(removed.audit_warning, false);
    assert.equal(fs.existsSync(manual.path), false);
    assert.equal(fs.existsSync(scheduled.path), true);

    admin(server.port, 'DROP DATABASE plan_fixture;');
    admin(server.port, archive);
    assert.equal(admin(server.port, 'SELECT id, HEX(payload) FROM plan_fixture.sample;').trim(), '17\t00FAFF');
    profile = await command('update_mysql_profile', { id: profile.id, revision: profile.revision, input: { ...input, name: '설정 변경됨' } });
    const updated = await state();
    assert.equal(updated.plan.requires_review, true);
    await assert.rejects(command('run_mysql_backup_plan', { ...planArgs(), revision: updated.plan.revision }), /계획을 검토/);
  } finally {
    await command('forget_mysql_password', { profileId: profile.id, revision: profile.revision });
  }
}

async function verifyCredentials(page, server) {
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: 'MySQL 암호 보관 검증' });
  const input = { name: '암호 보관 검증', host: 'localhost', port: server.port, database: 'visible_db',
    username: 'catalog_reader', environment: 'PROD', tls: true, ca_path: server.ca };
  let profile = await command('create_mysql_profile', { projectId: project.id, input });
  const args = (target = profile) => ({ profileId: target.id, revision: target.revision });
  const status = () => command('mysql_credential_status', args());
  const open = (options = {}, target = profile) => command('open_mysql', { ...args(target), confirmation: 'PROD', ...options });
  const close = session => command('close_mysql', { id: session.id });
  const useSaved = { password: null, useSavedPassword: true };
  const notStored = { supported: true, stored: false, usable: false };
  const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
  const remember = login.getByRole('checkbox', { name: '연결 성공 후 Windows에 암호 저장', exact: true });
  const useSavedControl = login.getByRole('checkbox', { name: '저장한 암호 사용', exact: true });
  const openLogin = () => page.getByRole('button', { name: 'MySQL 연결', exact: true }).click();

  try {
    assert.deepEqual(await status(), notStored);
    await close(await open({ password: secret }));
    assert.deepEqual(await status(), notStored);
    await assert.rejects(open({ password: 'bad-catalog-password', rememberPassword: true }), /사용자 이름과 암호/);
    assert.deepEqual(await status(), notStored);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await page.getByRole('button', { name: 'MySQL 암호 보관 검증 열기', exact: true }).click();
    await openLogin();
    await remember.waitFor();
    assert.equal(await remember.isChecked(), false);
    await login.getByLabel('MySQL 암호', { exact: true }).fill(secret);
    await remember.check();
    await login.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await login.getByRole('button', { name: '연결', exact: true }).click();
    await login.waitFor({ state: 'detached' });
    assert.deepEqual(await status(), { supported: true, stored: true, usable: true });
    await page.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
    await assert.rejects(open({ ...useSaved, confirmation: '' }), /PROD/);
    await assert.rejects(open({ ...useSaved, password: secret }), /암호를 선택하세요/);

    await withSecondDesktopInstance(root, async invoke => {
      const stored = await invoke('mysql_credential_status', args());
      assert.equal(stored.usable, true);
      const session = await invoke('open_mysql', { ...args(), ...useSaved, confirmation: 'PROD' });
      try {
        assert.equal(session.engine, engine);
        assert.equal(session.database, 'visible_db');
        assert.equal(session.credential_warning, null);
        assert.ok(!JSON.stringify({ stored, session }).includes(secret));
      } finally {
        await invoke('close_mysql', { id: session.id });
      }
    });

    await openLogin();
    await useSavedControl.check();
    assert.equal(await login.getByLabel('MySQL 암호', { exact: true }).count(), 0);
    await login.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await login.getByRole('button', { name: '연결', exact: true }).click();
    await login.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'MySQL 연결 끊기', exact: true }).click();
    await openLogin();
    await login.getByRole('button', { name: '저장한 암호 삭제', exact: true }).click();
    await login.getByText('저장한 암호를 삭제했습니다.', { exact: true }).waitFor();
    assert.deepEqual(await status(), notStored);
    await assert.rejects(open(useSaved), /저장된 MySQL 암호가 없습니다/);

    const remembered = await open({ password: secret, rememberPassword: true });
    await close(remembered);
    assert.equal(remembered.credential_warning, null);
    const previous = profile;
    profile = await command('update_mysql_profile', { id: profile.id, revision: profile.revision, input: { ...input, name: '설정 변경됨' } });
    assert.deepEqual(await status(), { supported: true, stored: true, usable: false });
    await assert.rejects(open(useSaved, previous), /연결이 변경/);
    await assert.rejects(open(useSaved), /저장된 MySQL 암호가 없습니다/);

    for (const file of ['workspace.sqlite', 'workspace.sqlite-wal']) {
      const target = path.join(process.env.STACKPORT_DATA_DIR, file);
      if (fs.existsSync(target)) assert.equal(fs.readFileSync(target).includes(secret), false);
    }
  } finally {
    await command('forget_mysql_password', args());
  }
}

async function verifySqlFile(page, server) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  admin(server.port, "GRANT CREATE, DROP, ALTER, LOCK TABLES ON script_db.* TO 'script_writer'@'%';");
  const project = await command('create_project', { name: engine + ' SQL 파일 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, 'MySQL · MariaDB');
  const profile = page.getByRole('dialog', { name: 'MySQL 계열 연결 추가', exact: true });
  await profile.getByLabel('연결 이름').fill('스트리밍 SQL');
  await profile.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await profile.getByLabel('포트').fill(String(server.port));
  await profile.getByLabel('사용자 이름').fill('script_writer');
  await profile.getByLabel('시작 데이터베이스 (선택)').fill('script_db');
  await profile.getByLabel('환경').selectOption('PROD');
  await profile.getByLabel('CA 인증서 경로 (선택)').fill(server.ca);
  await profile.getByRole('button', { name: '저장', exact: true }).click();
  const workspace = page.getByRole('region', { name: 'MySQL 작업 공간', exact: true });
  await workspace.getByRole('button', { name: 'MySQL 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'MySQL 계열 연결', exact: true });
  await login.getByLabel('MySQL 암호').fill(secret);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await workspace.getByRole('button', { name: 'SQL 편집기', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: engine + ' SQL 파일 실행', exact: true });
  const start = dialog.getByRole('button', { name: '파일 실행', exact: true });
  async function open() {
    await workspace.getByRole('button', { name: 'SQL 파일 실행', exact: true }).click();
    await dialog.getByText(/시작 DB script_db/).waitFor();
  }
  async function execute(file) {
    await dialog.getByLabel('실행할 SQL 파일').fill(file);
    await dialog.getByText('대상 데이터베이스와 신뢰할 수 있는 SQL 파일을 확인했습니다.').click();
    assert.equal(await start.isDisabled(), true);
    await dialog.getByLabel('운영 확인 문구 PROD').fill('PROD');
    await start.click();
  }
  const close = () => dialog.getByText('닫기', { exact: true }).click();
  const sql = (name, value) => {
    const file = path.join(root, name + '.sql');
    fs.writeFileSync(file, value);
    return file;
  };
  const resultQuery = 'SELECT COUNT(*), SUM(OCTET_LENGTH(payload)) FROM script_db.file_rows;';
  const value = 'x'.repeat(20000);
  const original = sql('streamed-fixture', [
    '\ufeff' + (maria ? '/*M!999999\\- enable the sandbox mode */' : '-- UTF-8 dump'),
    '/*!40101 SET @stackport_old_sql_mode = @@SESSION.sql_mode */;',
    'CREATE TABLE file_rows (id INT PRIMARY KEY, title VARCHAR(64), payload MEDIUMBLOB) ENGINE=InnoDB;',
    ...Array.from({ length: 110 }, (_, i) => "INSERT INTO file_rows VALUES (" + (i + 1) + ", '한글;행', '" + value + "');"),
    "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES';",
    "INSERT INTO file_rows (\"id\", title, payload) VALUES (500, '끝\\', X'00ff');",
    'SET SESSION sql_mode = @stackport_old_sql_mode;',
    'DELIMITER $$',
    'CREATE PROCEDURE file_insert()',
    "BEGIN INSERT INTO file_rows VALUES (501, '구분;기호', X'ff00'); SELECT 1; END$$",
    'DELIMITER ;',
    'CALL file_insert();',
  ].join('\r\n'));
  assert.ok(fs.statSync(original).size > 2 * 1024 * 1024);
  await open();
  await execute(path.join(root, 'missing.sql'));
  await dialog.getByText('SQL 파일 실행 실패', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '다시 실행 검토', exact: true }).click();
  await execute(original);
  await dialog.getByText('SQL 파일 실행 완료', { exact: true }).waitFor();
  const expected = admin(server.port, resultQuery).trim();
  assert.equal(expected, '112\t2200004');
  assert.equal(admin(server.port, 'SELECT HEX(title), HEX(payload) FROM script_db.file_rows WHERE id=500;').trim(), 'EB819D5C\t00FF');
  await close();

  const dump = run(path.join(binaryDir, maria ? 'mariadb-dump.exe' : 'mysqldump.exe'), [
    '--no-defaults', '--protocol=TCP', '-h', '127.0.0.1', '-P', String(server.port), '-u', 'root',
    maria ? '--skip-ssl' : '--ssl-mode=DISABLED', '--default-character-set=utf8mb4', '--hex-blob', '--skip-add-locks',
    ...(maria ? [] : ['--set-gtid-purged=OFF', '--no-tablespaces']), 'script_db', 'file_rows',
  ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, MYSQL_PWD: maria ? rootPassword : '' } });
  admin(server.port, 'RENAME TABLE script_db.file_rows TO script_db.file_rows_original;');
  await open();
  await execute(sql('native-dump', dump));
  await dialog.getByText('SQL 파일 실행 완료', { exact: true }).waitFor();
  assert.equal(admin(server.port, resultQuery).trim(), expected);
  assert.equal(admin(server.port, 'SELECT HEX(title), HEX(payload) FROM script_db.file_rows WHERE id=500;').trim(), 'EB819D5C\t00FF');
  await close();

  await open();
  await execute(sql('implicit-commit', [
    'START TRANSACTION;',
    "INSERT INTO file_rows VALUES (901, 'committed', NULL);",
    'CREATE TABLE file_boundary (id INT);',
    'START TRANSACTION;',
    "INSERT INTO file_rows VALUES (902, 'uncommitted', NULL);",
    "INSERT INTO file_rows VALUES (901, 'duplicate', NULL);",
    "INSERT INTO file_rows VALUES (903, 'not reached', NULL);",
  ].join('\n')));
  await dialog.getByText('SQL 파일 실행 실패', { exact: true }).waitFor();
  await dialog.getByText(/6행.*SQLSTATE 23000/).waitFor();
  await dialog.getByText(/이미 커밋된 변경은 유지/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '다시 실행 검토', exact: true }).count(), 0);
  assert.equal(admin(server.port, 'SELECT id FROM script_db.file_rows WHERE id >= 900 ORDER BY id;').trim(), '901');
  await close();

  await open();
  await execute(sql('cancel-stream', [
    'START TRANSACTION;',
    "INSERT INTO file_rows VALUES (991, 'cancelled', NULL);",
    'SELECT id FROM file_rows WHERE SLEEP(25) = 0 /* stackport_file_wait */;',
    "INSERT INTO file_rows VALUES (992, 'not reached', NULL);",
  ].join('\n')));
  await dialog.getByRole('progressbar', { name: 'SQL 파일 읽기 진행률' }).waitFor();
  let active = false;
  for (let attempt = 0; attempt < 35 && !active; attempt++) {
    active = Number(admin(server.port, "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'script_writer' AND INFO LIKE '%stackport_file_wait%';")) > 0;
    if (!active) await delay(100);
  }
  assert.equal(active, true);
  await dialog.getByRole('button', { name: '실행 중단', exact: true }).click();
  await dialog.getByText('SQL 파일 실행 중단', { exact: true }).waitFor();
  await dialog.getByText('서버가 실행 중단을 확인했습니다.', { exact: true }).waitFor();
  assert.equal(admin(server.port, 'SELECT COUNT(*) FROM script_db.file_rows WHERE id >= 990;').trim(), '0');
  await close();

  const entries = (await command('list_audit_events', {})).events.filter(event => event.operation.startsWith('mysql.sql.file'));
  assert.equal(entries.filter(event => event.outcome === 'succeeded').length, 2);
  assert.equal(entries.filter(event => event.operation === 'mysql.sql.file.cancel').length, 1);
  assert.ok(entries.every(event => event.policy === 'mysql-file-prod-confirmed'));
  assert.doesNotMatch(JSON.stringify(entries), /file_rows|streamed-fixture|native-dump|cancel-stream|stackport_file_wait/);
  assert.deepEqual(errors, []);
}

async function verifyModelDdlImport(page, { port }) {
  const schema = 'ddl_model_source';
  const lookup = 'ddl_model_lookup';
  admin(port, String.raw`
    CREATE DATABASE ${schema};
    CREATE DATABASE ${lookup};
    USE ${schema};
    CREATE TABLE ${lookup}.parent (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, code INT NOT NULL,
      location VARCHAR(64) NOT NULL DEFAULT 'C:\\reports\\draft' COMMENT 'C:\\archive''note',
      UNIQUE KEY uq_parent_code (code), KEY ix_parent_location (location DESC));
    CREATE TABLE ${schema}.parent (id BIGINT UNSIGNED PRIMARY KEY, code INT NOT NULL);
    CREATE TABLE ${lookup}.local_item (id BIGINT UNSIGNED, FOREIGN KEY (id) REFERENCES parent(id));
    CREATE TABLE ${schema}.item (id INT PRIMARY KEY, parent_code INT,
      CONSTRAINT fk_item_code FOREIGN KEY (parent_code) REFERENCES ${lookup}.parent(code) ON UPDATE CASCADE);
    CREATE VIEW ${schema}.item_summary AS SELECT id FROM ${schema}.item;
  `);
  const localScope = admin(port, `SELECT REFERENCED_TABLE_SCHEMA FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA='${lookup}' AND TABLE_NAME='local_item' AND REFERENCED_TABLE_NAME='parent';`).trim();
  assert.equal(localScope, lookup);
  const exportFile = path.join(root, 'model-source.sql');
  const dump = run(path.join(binaryDir, maria ? 'mariadb-dump.exe' : 'mysqldump.exe'), [
    '--no-defaults', '--protocol=TCP', '-h', '127.0.0.1', '-P', String(port), '-u', 'root',
    maria ? '--skip-ssl' : '--ssl-mode=DISABLED', '--no-data', '--skip-triggers',
    ...(maria ? [] : ['--set-gtid-purged=OFF', '--no-tablespaces']), '--databases', lookup, schema,
  ], { env: { ...process.env, MYSQL_PWD: maria ? rootPassword : '' } });
  fs.writeFileSync(exportFile, dump);

  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const { id: projectId } = await command('create_project', { name: `${engine} SQL DDL 가져오기 검증` });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  await page.getByRole('button', { name: '모델', exact: true }).click();
  await page.getByRole('button', { name: 'SQL DDL 가져오기', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'SQL DDL 가져오기', exact: true });
  await file.getByLabel('SQL DDL 파일 경로').fill(exportFile);
  const modelEngine = maria ? 'maria_db' : 'mysql';
  await file.getByLabel('SQL 방언').selectOption(modelEngine);
  await file.getByRole('button', { name: '구조 읽기', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
  await preview.getByRole('status').getByText('테이블 4개 · 관계 2개', { exact: true }).waitFor({ timeout: 10_000 }).catch(async error => {
    throw new Error(`${error.message}\n${await page.getByRole('dialog').allTextContents()}`, { cause: error });
  });
  await preview.getByRole('checkbox', { name: `${lookup}.parent`, exact: true }).uncheck();
  await preview.getByText('선택 범위 밖의 관계 2개 제외', { exact: true }).waitFor();
  await preview.getByRole('checkbox', { name: `${lookup}.parent`, exact: true }).check();
  assert.deepEqual(await command('list_schema_models', { projectId }), []);
  await preview.getByLabel('모델 이름', { exact: true }).fill(`${engine} SQL 모델`);
  await preview.getByRole('button', { name: '모델 만들기', exact: true }).click();
  await page.getByRole('heading', { name: `${engine} SQL 모델`, exact: true }).waitFor();
  const [{ id }] = await command('list_schema_models', { projectId });
  const { document } = await command('open_schema_model', { projectId, id });
  assert.equal(document.engine, modelEngine);
  const parent = document.entities.find(entity => entity.schema === lookup && entity.name === 'parent');
  assert.equal(parent.columns[0].identity, 'by_default');
  assert.equal(parent.columns[2].comment, "C:\\archive'note");
  assert.equal(parent.indexes.find(index => index.name === 'ix_parent_location').columns[0].descending, true);
  assert.ok(document.relationships.every(relation => relation.target === parent.id));
  const { sql } = await command('preview_schema_model_ddl', { document, engine: modelEngine });
  const replay = sql.replaceAll('`' + lookup + '`', '`ddl_model_restored_lookup`').replaceAll('`' + schema + '`', '`ddl_model_restored_source`');
  admin(port, replay);
  const result = admin(port, `INSERT INTO ddl_model_restored_lookup.parent (code) VALUES (1);
    INSERT INTO ddl_model_restored_source.item (id, parent_code) VALUES (1, 1);
    UPDATE ddl_model_restored_lookup.parent SET code=2;
    SELECT HEX(location), (SELECT parent_code FROM ddl_model_restored_source.item) FROM ddl_model_restored_lookup.parent;`).trim();
  assert.equal(result, Buffer.from('C:\\reports\\draft').toString('hex').toUpperCase() + '\t2');
  assert.equal(fs.readFileSync(exportFile, 'utf8'), dump);
}

async function main() {
  let server, browser;
  try {
    server = await fixture();
    if (process.env.STACKPORT_MYSQL_OPERATIONS_ONLY === '1') {
      await require('./database-workspace.cjs').runDatabaseWorkspace(page => verify(page, server, 'operations'));
      console.log(engine + ' background query passed (Operations privacy, Escape, cancellation and idle status).');
      return;
    }
    if (process.env.STACKPORT_MYSQL_MONITOR_ACTION_ONLY === '1') {
      await require('./database-workspace.cjs').runDatabaseWorkspace(page => verify(page, server, 'monitor-actions'));
      console.log(engine + ' Windows monitor passed (visibility, permissions, refreshed identities, cancellation and surviving connection).');
      return;
    }
    if (process.env.STACKPORT_MYSQL_CAPABILITIES_ONLY === '1') {
      await require('./database-workspace.cjs').runDatabaseWorkspace(page => verify(page, server, 'capabilities'));
      console.log(engine + ' negotiated plan formats, PREPARE-only detection, unsupported actions, session isolation and reconnection passed.');
      return;
    }
    browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9369');
    const page = browser.contexts()[0].pages()[0];
    if (process.env.STACKPORT_MASK_TEST === '1') {
      await require('./column-mask-native.cjs').verify(page, server, engine, secret, sql => admin(server.port, sql));
      return;
    }
    if (process.env.STACKPORT_MYSQL_MODEL_DDL_ONLY === '1') {
      await verifyModelDdlImport(page, server);
      console.log(`${engine} native schema dump was imported through the Windows model editor and replayed on the server.`);
      return;
    }
    if (process.env.STACKPORT_NETWORK_DICTIONARY_ONLY === '1') {
      await require('./relational-dictionary-schedule.cjs').verifyNetworkDictionarySchedule(page, {
        root, engine: 'mysql', label: engine, password: secret, schema: 'visible_db', object: 'catalog_child', metadata: /ck_catalog_amount/,
        input: { name: '사전 예약 검증', host: 'localhost', port: server.port, database: 'visible_db', username: 'catalog_reader',
          environment: 'PROD', tls: true, ca_path: server.ca },
      });
      console.log(`${engine} scheduled dictionary passed with saved credentials and a second application instance.`);
      return;
    }
    if (process.env.STACKPORT_DB_PROFILE_TEST_ONLY === '1') {
      await require('./database-profile-test.cjs').verifyDatabaseProfileTest(page, {
        engine: 'mysql', secret, settings: {
          host: 'localhost', port: server.port, username: 'catalog_reader', database: 'visible_db', tls: true,
          ca_path: server.ca, client_certificate_path: null, client_key_path: null,
        },
      });
      console.log(`${engine} draft connection verified TLS, login and read without saving a profile.`);
      return;
    }
    if (process.env.STACKPORT_MYSQL_PALETTE_ONLY === '1') {
      await verify(page, server, 'palette');
      console.log(engine + ' Windows palette and object favorites passed (scope, authenticated reopen, cancel, focus and unpin).');
      return;
    }
    if (process.env.STACKPORT_MYSQL_SEARCH_ONLY === '1') {
      await verify(page, server, 'search');
      console.log(`${engine} Windows value and object searches passed (scope, permissions, literal matches, composite keys, paging and navigation).`);
      return;
    }
    if (process.env.STACKPORT_MYSQL_FK_ONLY === '1') {
      await verify(page, server, 'fk');
      console.log(engine + ' Windows foreign-key picker, relationship tabs and record form passed (permissions, cancellation, paging, bookmarks, exact composite keys, PROD apply and stale mappings).');
      return;
    }
    if (process.env.STACKPORT_MYSQL_DIAGRAM_ONLY === '1') {
      await verify(page, server, 'diagram');
      console.log(`${engine} live dictionary, diagrams, model import, conversion DDL replay and model sync passed.`);
      return;
    }
    if (process.env.STACKPORT_MYSQL_MODEL_CREATE_ONLY === '1') {
      await verify(page, server, 'model-create');
      console.log(`${engine} Windows model creation and index changes passed (combined ALTER, catalog verification and partial outcomes).`);
      return;
    }
    if (process.env.STACKPORT_MYSQL_FILE_ONLY === '1') {
      await verifySqlFile(page, server);
      console.log(engine + ' Windows SQL file streaming passed (large UTF-8 script, native dump, SQL modes, partial commit, retry, cancellation and audit).');
      return;
    }
    if (process.env.STACKPORT_MYSQL_PLAN_ONLY === '1') {
      await verifyBackupPlan(page, server);
      console.log(`${engine} Windows backup plan passed (validated tools, manual and scheduled SQL, digest, history, revision review and restored data).`);
      return;
    }
    if (process.env.STACKPORT_MYSQL_CREDENTIAL_ONLY === '1') {
      await verifyCredentials(page, server);
      console.log(`${engine} Windows credential flow passed (opt-in, failed login, production confirmation, restart, profile changes and deletion).`);
      return;
    }
    if (process.env.STACKPORT_MYSQL_BACKUP_ONLY !== '1') {
      await verify(page, server);
      console.log(`${engine} Windows E2E passed (TLS, SSH, catalog, activity, grid, read-only SQL, scripts, transactions, cancellation, execution plans and export).`);
    }
    await verifyBackup(page, server);
    console.log(`${engine} Windows logical backup and native SQL restore passed.`);
    await verifyAppRestore(page, server);
    console.log(`${engine} Windows app restore passed (reviewed snapshot, database conflict, partial result, and verified counts).`);
  } catch (cause) {
    const log = path.join(root, 'server.log');
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').slice(-3000));
    throw cause;
  } finally {
    try { if (browser) await browser.close(); }
    finally { if (server) await stopServer(server.server, server.port); }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
