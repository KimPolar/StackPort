/* Run against an isolated Windows StackPort instance with WebView2 CDP enabled. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('node:http');
const { createServer: createTcpServer } = require('node:net');
const { once } = require('node:events');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
if (!root || !data || !path.resolve(data).startsWith(path.resolve(root) + path.sep)) {
  throw new Error('Use an isolated data directory under STACKPORT_TEST_ROOT.');
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const sources = [];
  try {
    const page = browser.contexts()[0].pages()[0];
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const runtime = await command('get_runtime_info');
    assert.equal(path.relative(fs.realpathSync.native(data), fs.realpathSync.native(runtime.data_directory)), '');
    const define = async (name, environment, retryLimit = 0, project = null) => {
      project ??= await command('create_project', { name: `${name} 프로젝트` });
      const file = path.join(root, `${name}.sqlite`);
      const db = new DatabaseSync(file);
      sources.push(db);
      db.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('배치 검증');");
      const profile = await command('create_sqlite_profile', { projectId: project.id, name, path: file, environment });
      const folder = fs.mkdtempSync(path.join(root, 'snapshot-'));
      const saved = await command('save_sqlite_backup_plan', {
        profileId: profile.id,
        input: { directory: folder, prefix: 'batch-gui', retention_days: 7, timeout_seconds: 60, retry_limit: retryLimit },
      });
      return { db, folder, profile, project, revision: saved.plan.revision };
    };
    if (process.env.STACKPORT_BACKUP_FAVORITE_ONLY === '1') {
      await verifyBackupFavorites(page, command, define);
      assert.deepEqual(errors, []);
      console.log('Windows backup favorites passed (plan and batch opening, scope, stale revisions, cascade and no execution).');
      return;
    }
    if (process.env.STACKPORT_BACKUP_SELECTION_ONLY === '1') {
      await verifyBackupSelection(page, command, define);
      assert.deepEqual(errors, []);
      console.log('Windows selected connections prepared and ran only their reviewed backup plans.');
      return;
    }
    const first = await define('운영 백업', 'PROD', 1);
    const second = await define('개발 백업', 'DEV');
    await page.getByRole('button', { name: '작업 기록', exact: true }).click();
    await page.getByRole('group', { name: '작업 기록 유형', exact: true }).getByRole('button', { name: '백업 배치', exact: true }).click();
    const view = page.getByRole('region', { name: '백업 배치', exact: true });
    const settingsToggle = view.getByText('배치 설정', { exact: true });
    const openVariables = view.getByRole('button', { name: '작업 공간 일반 변수', exact: true });
    assert.equal(await openVariables.isVisible(), false);
    await settingsToggle.press('Enter');
    await openVariables.click();
    const workspaceVariables = page.getByRole('dialog', { name: '작업 공간 일반 변수', exact: true });
    await workspaceVariables.getByLabel('변수 목록').fill('RUN_LABEL=workspace-default');
    await workspaceVariables.getByRole('button', { name: '저장', exact: true }).click();
    await workspaceVariables.getByText('작업 공간 변수를 저장했습니다.', { exact: true }).waitFor();
    await workspaceVariables.getByRole('button', { name: '닫기', exact: true }).click();
    assert.equal(await openVariables.evaluate(trigger => trigger === document.activeElement), true);
    const form = view.getByRole('form', { name: '새 백업 배치' });
    const result = view.getByRole('region', { name: '배치 항목 결과' });
    const dependency = form.getByLabel('개발 백업 선행 계획');
    const prerequisite = dependency.locator('..').getByRole('combobox', { name: '운영 백업 실행 조건', exact: true });
    const prefix = form.getByLabel('개발 백업 파일 이름 접두어');
    const prefixMode = prefix.locator('..').getByRole('combobox', { name: '개발 백업 접두어 방식', exact: true });
    const prepare = async (name, condition = 'succeeded') => {
      await view.getByRole('button', { name: '새 배치', exact: true }).click();
      await form.getByLabel('배치 이름').fill(name);
      const limit = form.getByLabel('배치 동시 실행 한도');
      assert.equal(await limit.inputValue(), '1');
      await limit.selectOption('2');
      await form.getByRole('checkbox', { name: /^개발 백업/ }).check();
      await form.getByRole('checkbox', { name: /^운영 백업/ }).check();
      await dependency.click();
      await prerequisite.selectOption(condition);
      await dependency.click();
      const submit = form.getByRole('button', { name: '배치 실행', exact: true });
      assert.equal(await submit.isDisabled(), true);
      await form.getByLabel('운영 환경 확인').fill('PROD');
      return submit;
    };
    const firstSubmit = await prepare('두 계획 확인');
    await form.getByText('배치 일반 변수', { exact: true }).click();
    await form.getByLabel('배치 변수 목록').fill('RUN_LABEL=batch-override');
    await form.getByLabel('운영 백업 파일 이름 접두어').click();
    await form.getByRole('combobox', { name: '운영 백업 접두어 방식', exact: true }).selectOption('variable');
    await form.getByLabel('운영 백업 접두어 변수 이름').fill('RUN_LABEL');
    await form.getByLabel('운영 백업 파일 이름 접두어').click();
    await prefix.click();
    await prefixMode.selectOption('previous_run');
    await prefix.click();
    const productionConfirmation = form.getByLabel('운영 환경 확인');
    await productionConfirmation.fill('');
    const preview = form.getByRole('region', { name: '배치 실행 미리보기' });
    await form.getByRole('button', { name: '실행 미리보기', exact: true }).click();
    await preview.getByText(/동시 실행 최대/).waitFor();
    await preview.getByText(/운영 환경 확인이 필요/).waitFor();
    await preview.getByRole('listitem').nth(0).getByText(/batch-override-.*\.sqlite/).waitFor();
    await preview.getByRole('listitem').nth(1).getByText(/운영 백업 실행 ID가 접두어/).waitFor();
    assert.equal(await firstSubmit.isDisabled(), true);
    assert.equal((await command('list_backup_batches', { before: null })).entries.length, 0);
    assert.deepEqual(fs.readdirSync(first.folder), []);
    assert.deepEqual(fs.readdirSync(second.folder), []);
    await form.getByLabel('배치 이름').fill('수정한 초안');
    await preview.waitFor({ state: 'detached' });
    await form.getByLabel('배치 이름').fill('두 계획 확인');
    await productionConfirmation.fill('PROD');
    await form.getByRole('button', { name: '템플릿으로 저장', exact: true }).click();
    await form.getByText('템플릿 저장 완료 · v1', { exact: true }).waitFor();
    await firstSubmit.click();
    await result.getByText('두 계획 확인', { exact: true }).waitFor();
    await result.getByText('성공', { exact: true }).waitFor();
    await result.getByText('적용한 일반 변수', { exact: true }).click();
    await result.getByText('RUN_LABEL=batch-override', { exact: true }).waitFor();
    assert.match(fs.readdirSync(first.folder)[0], /^batch-override-/);
    await result.getByText(/동시 실행 최대 2개/).waitFor();
    const completed = result.getByRole('listitem');
    assert.equal(await completed.count(), 2);
    await completed.nth(0).getByText('운영 백업', { exact: true }).waitFor();
    await completed.nth(1).getByText('개발 백업', { exact: true }).waitFor();
    await completed.nth(1).getByText('선행 계획 · 운영 백업', { exact: true }).waitFor();
    await completed.nth(1).getByText('백업 파일', { exact: true }).click();
    await completed.nth(1).getByText('SHA-256', { exact: true }).waitFor();
    await completed.nth(1).getByText('접두어', { exact: true }).waitFor();
    assert.match(fs.readdirSync(second.folder)[0], /^[a-f0-9]{8}-[a-f0-9-]{27}-/);
    for (const { folder } of [first, second]) {
      const [file] = fs.readdirSync(folder);
      const copy = new DatabaseSync(path.join(folder, file), { readOnly: true });
      try { assert.equal(copy.prepare('SELECT value FROM fixture').get().value, '배치 검증'); }
      finally { copy.close(); }
    }

    const library = page.getByRole('dialog', { name: '백업 배치 템플릿' });
    const catalog = library.getByRole('region', { name: '템플릿 목록', exact: true });
    const openTemplate = async name => {
      await view.getByRole('button', { name: '배치 템플릿', exact: true }).click();
      await library.waitFor();
      try { await catalog.getByRole('button', { name }).click({ timeout: 10000 }); }
      catch (error) { throw new Error(await library.ariaSnapshot(), { cause: error }); }
      await library.getByRole('button', { name: '배치에 불러오기', exact: true }).waitFor();
    };
    await openTemplate('두 계획 확인 v1 · 계획 2개');
    await library.getByText('선행 계획 · 운영 백업', { exact: true }).waitFor();
    await library.getByText('파일 이름 접두어 · 선행 실행 ID (운영 백업)', { exact: true }).waitFor();
    await library.getByText('파일 이름 접두어 · 일반 변수 RUN_LABEL', { exact: true }).waitFor();
    await library.getByText('동시 실행 최대 2개', { exact: true }).waitFor();
    await library.getByRole('button', { name: '배치에 불러오기', exact: true }).click();
    assert.equal(await form.getByLabel('배치 이름').inputValue(), '두 계획 확인');
    await form.getByText('배치 일반 변수 1개', { exact: true }).click();
    assert.equal(await form.getByLabel('배치 변수 목록').inputValue(), 'RUN_LABEL=batch-override');
    assert.equal(await form.getByLabel('배치 동시 실행 한도').inputValue(), '2');
    await dependency.click();
    assert.equal(await prerequisite.inputValue(), 'succeeded');
    await prerequisite.selectOption('');
    await dependency.click();
    await prefix.click();
    assert.equal(await prefixMode.inputValue(), 'previous_run');
    await prefixMode.selectOption('');
    await prefix.click();
    const development = form.getByRole('checkbox', { name: /^개발 백업/ });
    await development.uncheck();
    await development.check();
    await form.getByLabel('배치 이름').fill('대기 항목 중단 확인');
    await form.getByRole('button', { name: '새 버전 저장', exact: true }).click();
    await form.getByText('템플릿 저장 완료 · v2', { exact: true }).waitFor();
    await openTemplate('대기 항목 중단 확인 v2 · 계획 2개');
    await library.getByLabel('버전 이력').selectOption('1');
    await library.getByRole('button', { name: '이 버전 복제', exact: true }).click();
    await library.getByText('템플릿 사본을 저장했습니다.', { exact: true }).waitFor();
    await catalog.getByRole('button', { name: /^두 계획 확인 사본 /, pressed: true }).waitFor();
    await library.getByRole('button', { name: '닫기', exact: true }).click();
    await form.getByLabel('운영 환경 확인').fill('PROD');
    const submit = form.getByRole('button', { name: '배치 실행', exact: true });
    const blocked = view.getByText('진행 중인 작업이 끝나면 템플릿을 열 수 있습니다.', { exact: true });
    first.db.exec('BEGIN EXCLUSIVE;');
    try {
      await submit.click();
      await result.getByText('대기 항목 중단 확인', { exact: true }).waitFor();
      await result.getByRole('listitem').nth(0).getByText('실행 중', { exact: true }).waitFor();
      assert.equal(await view.getByRole('button', { name: '배치 템플릿', exact: true }).isDisabled(), true);
      await page.keyboard.press('Control+Shift+P');
      const search = page.getByRole('combobox', { name: '명령 검색', exact: true });
      await search.fill('백업 배치 템플릿');
      await page.getByRole('option', { name: /백업 배치 템플릿/ }).waitFor();
      await search.press('Enter');
      await blocked.waitFor();
      assert.equal(await library.count(), 0);
      await result.getByRole('button', { name: '배치 중단', exact: true }).click();
      await result.getByRole('button', { name: '중단 처리 중…', exact: true })
        .or(result.getByText('중단됨', { exact: true })).waitFor();
    } finally { first.db.exec('ROLLBACK;'); }
    await result.getByText('중단됨', { exact: true }).waitFor();
    await blocked.waitFor({ state: 'detached' });
    assert.equal(await library.count(), 0);
    await result.getByRole('listitem').nth(1).getByText('건너뜀', { exact: true }).waitFor();
    assert.equal(fs.readdirSync(first.folder).length, 1);
    assert.equal(fs.readdirSync(second.folder).length, 1);

    await result.getByRole('button', { name: '미실행 항목 이어서 실행', exact: true }).click();
    const resume = view.getByRole('form', { name: '미실행 항목 검토' });
    assert.equal(await resume.getByRole('listitem').count(), 1);
    await resume.getByText('개발 백업', { exact: true }).waitFor();
    assert.equal(await resume.getByLabel('운영 환경 확인').count(), 0);
    await resume.getByRole('button', { name: '이어서 실행', exact: true }).click();
    await result.getByRole('button', { name: '이전 배치 보기', exact: true }).waitFor();
    await result.getByText('성공', { exact: true }).waitFor();
    await result.getByText(/동시 실행 최대 2개/).waitFor();
    assert.equal(await result.getByRole('listitem').count(), 1);
    assert.equal(fs.readdirSync(first.folder).length, 1);
    assert.equal(fs.readdirSync(second.folder).length, 2);
    await result.getByRole('button', { name: '이전 배치 보기', exact: true }).click();
    await result.getByRole('listitem').nth(1).getByText('건너뜀', { exact: true }).waitFor();
    assert.equal(await result.getByRole('button', { name: '미실행 항목 이어서 실행', exact: true }).count(), 0);
    await result.getByRole('button', { name: '이어진 배치 보기', exact: true }).click();
    await result.getByRole('listitem').getByText('개발 백업', { exact: true }).waitFor();

    const branch = await prepare('실패 분기 확인', 'failed');
    await branch.click();
    await result.getByText('실패 분기 확인', { exact: true }).waitFor();
    await result.getByText('성공', { exact: true }).waitFor();
    await result.getByRole('listitem').nth(1).getByText('조건 미충족', { exact: true }).waitFor();
    assert.equal(fs.readdirSync(second.folder).length, 2);

    const unavailable = `${first.folder}-unavailable`;
    fs.renameSync(first.folder, unavailable);
    try {
      const fallback = await prepare('실제 실패 후 실행', 'failed');
      await fallback.click();
      await result.getByText('실제 실패 후 실행', { exact: true }).waitFor();
      await result.getByText('부분 성공', { exact: true }).waitFor();
      await result.getByRole('listitem').nth(1).getByText('실패 시 실행 · 운영 백업', { exact: true }).waitFor();
      assert.equal(fs.readdirSync(second.folder).length, 3);
    } finally { fs.renameSync(unavailable, first.folder); }

    fs.renameSync(first.folder, unavailable);
    try {
      const retry = await prepare('재시도 후 성공', 'failed');
      await form.getByLabel('계획의 재시도 설정 사용').check();
      await form.getByRole('button', { name: '실행 미리보기', exact: true }).click();
      await form.getByRole('region', { name: '배치 실행 미리보기' }).getByText(/재시도 최대 1회, 1분 간격/).waitFor();
      await retry.click();
      await result.getByText('재시도 후 성공', { exact: true }).waitFor();
      await result.getByText('재시도 대기', { exact: true }).waitFor();
      fs.renameSync(unavailable, first.folder);
      const { entries } = await command('list_backup_batches', { before: null });
      const batch = entries.find(entry => entry.name === '재시도 후 성공');
      assert.ok(batch);
      // Only the isolated fixture clock is advanced to avoid waiting a full minute.
      const metadata = new DatabaseSync(path.join(data, 'workspace.sqlite'));
      try {
        metadata.exec('PRAGMA busy_timeout=5000');
        assert.equal(metadata.prepare('UPDATE backup_batch_items SET retry_at=1 WHERE batch_id=? AND retry_at IS NOT NULL').run(batch.id).changes, 1);
      } finally { metadata.close(); }
      await result.getByText('성공', { exact: true }).waitFor();
      await result.getByText('조건 미충족', { exact: true }).waitFor();
      await result.getByText('시도 이력 2건', { exact: true }).click();
      await result.getByText(/1번째 시도 · 실패/).waitFor();
      await result.getByText(/2번째 시도 · 무결성 검사 통과/).waitFor();
    } finally {
      if (fs.existsSync(unavailable)) fs.renameSync(unavailable, first.folder);
    }
    const requests = [];
    const receiver = createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        requests.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
        if (requests.length === 1) response.writeHead(204);
        else if (requests.length === 2) response.writeHead(302, { Location: '/unexpected' });
        else response.writeHead(500);
        response.end();
      });
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    try {
      const initial = await command('backup_webhook_settings');
      assert.equal(initial.enabled, false);
      const openWebhook = view.getByRole('button', { name: '백업 결과 Webhook', exact: true });
      const webhook = page.getByRole('dialog', { name: '백업 결과 Webhook', exact: true });
      await openWebhook.click();
      await webhook.getByLabel('수신 주소').fill(`http://127.0.0.1:${receiver.address().port}/backup`);
      const token = 'stackport-fixture-webhook-token';
      await webhook.getByLabel('인증 토큰').fill(token);
      await webhook.getByLabel('배치 결과 전송').check();
      await webhook.getByRole('button', { name: '저장', exact: true }).click();
      await webhook.getByText('Webhook 설정을 저장했습니다.', { exact: true }).waitFor();
      assert.equal(await webhook.getByLabel('인증 토큰').inputValue(), '');
      const saved = await command('backup_webhook_settings');
      assert.equal(saved.token_saved, true);
      assert.equal(JSON.stringify(saved).includes(token), false);
      await webhook.getByRole('button', { name: '닫기', exact: true }).click();

      for (const [name, delivery] of [['전송 승인 확인', 'Webhook 전송 완료 · HTTP 204'], ['전송 리디렉션 차단', /Webhook 전송 실패 · HTTP 302/]]) {
        await (await prepare(name)).click();
        await result.getByText(name, { exact: true }).waitFor();
        await result.getByText('성공', { exact: true }).waitFor();
        await result.getByText(delivery).waitFor();
      }
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/backup');
        assert.equal(request.headers.authorization, `Bearer ${token}`);
        const payload = JSON.parse(request.body);
        assert.equal(request.headers['idempotency-key'], payload.batch_id);
        assert.equal(payload.event, 'backup.batch.finished');
        assert.equal(payload.status, 'succeeded');
        assert.equal(payload.succeeded_count, 2);
        assert.deepEqual(Object.keys(payload).sort(), [
          'batch_id', 'event', 'finished_at', 'item_count', 'not_selected_count', 'started_at', 'status', 'succeeded_count',
        ]);
      }

      await openWebhook.click();
      await webhook.getByLabel('배치 결과 전송').uncheck();
      await webhook.getByLabel('저장한 토큰 삭제').check();
      await webhook.getByRole('button', { name: '저장', exact: true }).click();
      await webhook.getByText('Webhook 설정을 저장했습니다.', { exact: true }).waitFor();
      assert.equal((await command('backup_webhook_settings')).token_saved, false);
      assert.equal(await webhook.getByRole('alert').count(), 0);
      await webhook.getByRole('button', { name: '닫기', exact: true }).click();
    } finally {
      try {
        const current = await command('backup_webhook_settings');
        if (current.enabled || current.token_saved) await command('save_backup_webhook_settings', {
          input: { revision: current.revision, endpoint: '', enabled: false, clear_token: true },
        });
      } finally {
        receiver.closeAllConnections();
        await new Promise(resolve => receiver.close(resolve));
      }
    }
    await verifyEmail(page, command, view, result, prepare);
    assert.deepEqual(errors, []);
    console.log('Desktop batch workflow passed, including the retry policy preview, attempt history, webhook and SMTP delivery receipts.');
  } finally {
    for (const source of sources) source.close();
    await browser.close();
  }
}

async function verifyBackupSelection(page, command, define) {
  const production = await define('선택 운영', 'PROD');
  const development = await define('선택 개발', 'DEV', 0, production.project);
  const unselected = await define('선택 밖 계획', 'DEV', 0, production.project);
  const other = await define('다른 프로젝트 계획', 'DEV');
  const missingFile = path.join(root, 'without-plan.sqlite');
  const db = new DatabaseSync(missingFile);
  db.exec('CREATE TABLE fixture(value TEXT)');
  db.close();
  await command('create_sqlite_profile', {
    projectId: production.project.id, name: '계획 미등록', path: missingFile, environment: 'DEV',
  });

  await page.reload();
  const project = page.getByLabel('프로젝트', { exact: true });
  await project.selectOption(production.project.id);
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  await explorer.getByRole('button', { name: '여러 연결 선택', exact: true }).click();
  for (const name of ['선택 운영', '선택 개발', '계획 미등록']) {
    await explorer.getByRole('checkbox', { name: `SQLite ${name} 선택`, exact: true }).check();
  }
  await explorer.getByRole('button', { name: 'DB 백업 배치', exact: true }).click();
  const form = page.getByRole('form', { name: '새 백업 배치', exact: true });
  const plans = form.getByRole('group', { name: '백업 계획 선택', exact: true });
  await plans.getByRole('checkbox', { name: /^선택 운영/, checked: true }).waitFor();
  await plans.getByRole('checkbox', { name: /^선택 개발/, checked: true }).waitFor();
  assert.equal(await plans.getByRole('checkbox').count(), 2);
  await form.getByText('저장된 백업 계획이 없는 연결 1개', { exact: true }).waitFor();
  await form.getByText('계획 미등록', { exact: true }).waitFor();
  assert.equal((await command('list_backup_batches', { before: null })).entries.length, 0);

  await form.getByLabel('배치 이름', { exact: true }).fill('탐색기 백업 배치');
  const run = form.getByRole('button', { name: '배치 실행', exact: true });
  assert.equal(await run.isDisabled(), true);
  await form.getByRole('button', { name: '실행 미리보기', exact: true }).click();
  const preview = form.getByRole('region', { name: '배치 실행 미리보기', exact: true });
  await preview.getByText('선택 운영', { exact: true }).waitFor();
  await preview.getByText('선택 개발', { exact: true }).waitFor();
  assert.equal(await preview.getByRole('listitem').count(), 2);
  assert.equal((await command('list_backup_batches', { before: null })).entries.length, 0);
  for (const { folder } of [production, development, unselected, other]) assert.deepEqual(fs.readdirSync(folder), []);

  await form.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await run.click();
  const result = page.getByRole('region', { name: '배치 항목 결과', exact: true });
  await result.locator(':scope > header').getByText('성공', { exact: true }).waitFor();
  const { entries } = await command('list_backup_batches', { before: null });
  assert.equal(entries.length, 1);
  const batch = await command('backup_batch_status', { id: entries[0].id });
  assert.deepEqual(batch.items.map(item => item.profile_id).sort(), [production.profile.id, development.profile.id].sort());
  for (const { folder } of [production, development]) assert.equal(fs.readdirSync(folder).length, 1);
  for (const { folder } of [unselected, other]) assert.deepEqual(fs.readdirSync(folder), []);

  await project.selectOption(other.project.id);
  await form.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('region', { name: '백업 배치', exact: true }).count(), 0);
}

async function verifyBackupFavorites(page, command, define) {
  const first = await define('즐겨찾기 계획', 'PROD');
  const second = await define('보조 계획', 'DEV', 0, first.project);
  const outside = await define('다른 계획', 'DEV');
  const projectId = first.project.id;
  const save = (name, plans, previous = null) => command('save_backup_batch_template', { previous, input: {
    name, items: plans.map(({ profile, revision }) => ({ profile_id: profile.id, revision })),
    variables: { PRIVATE_LABEL: 'fixture-detail-excluded-from-favorites' },
  } });
  const plan = { kind: 'backup_plan', profile_id: first.profile.id };
  const scopeArgs = (target, scope = 'project') => ({ projectId, scope, target });
  const list = () => command('list_workspace_favorites', { projectId });
  const resolve = (target, scope) => command('resolve_workspace_task_favorite', scopeArgs(target, scope));
  await assert.rejects(command('set_workspace_favorite', { ...scopeArgs({ kind: 'backup_plan', profile_id: outside.profile.id }), present: true }), /저장된 백업 계획/);
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  await page.getByRole('button', { name: '즐겨찾기 계획 PROD', exact: true }).click();
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  const scopes = explorer.getByRole('group', { name: '즐겨찾기 범위', exact: true });
  const project = scopes.getByRole('button', { name: '프로젝트', exact: true });
  const personal = scopes.getByRole('button', { name: '개인', exact: true });
  const planDialog = page.getByRole('dialog', { name: 'SQLite 백업 계획', exact: true });
  const planShortcut = explorer.getByRole('button', { name: '프로젝트 즐겨찾기 즐겨찾기 계획 열기', exact: true });
  await project.click();
  await page.getByRole('button', { name: '백업', exact: true }).click();
  await page.getByRole('dialog', { name: 'SQLite 백업', exact: true }).getByRole('button', { name: '백업 계획', exact: true }).click();
  await planDialog.getByRole('button', { name: '즐겨찾기 계획 프로젝트 즐겨찾기', exact: true }).click();
  await planDialog.getByRole('button', { name: '즐겨찾기 계획 프로젝트 즐겨찾기', exact: true, pressed: true }).waitFor();
  await planDialog.getByRole('button', { name: '닫기', exact: true }).click();
  await planShortcut.click();
  await planDialog.getByRole('button', { name: '즐겨찾기 계획 프로젝트 즐겨찾기', exact: true, pressed: true }).waitFor();
  await planDialog.getByRole('button', { name: '닫기', exact: true }).click();

  await page.getByRole('button', { name: '작업 기록', exact: true }).click();
  const types = page.getByRole('group', { name: '작업 기록 유형', exact: true });
  const runs = types.getByRole('button', { name: '백업 실행', exact: true });
  const batches = types.getByRole('button', { name: '백업 배치', exact: true });
  const verifyActiveType = active => Promise.all(['감사 기록', '백업 실행', '백업 배치'].map(name =>
    types.getByRole('button', { name, exact: true, pressed: name === active }).waitFor()));
  await verifyActiveType('감사 기록');
  await batches.click();
  await verifyActiveType('백업 배치');
  const view = page.getByRole('region', { name: '백업 배치', exact: true });
  const openLibrary = view.getByRole('button', { name: '배치 템플릿', exact: true });
  const newBatch = view.getByRole('button', { name: '새 배치', exact: true });
  const emptyHistory = view.getByRole('region', { name: '배치 실행 기록', exact: true })
    .getByText('새 배치를 시작하면 여기에 실행 기록이 표시됩니다.');
  await view.getByRole('heading', { name: '백업 배치', exact: true, level: 2 }).waitFor();
  await view.getByText('배치 설정', { exact: true }).waitFor();
  await emptyHistory.waitFor();
  if (process.env.STACKPORT_TEST_SCREENSHOT) {
    await page.screenshot({ path: path.join(root, 'backup-batch-workspace.png') });
  }
  const metrics = await page.context().newCDPSession(page);
  try {
    await metrics.send('Emulation.setDeviceMetricsOverride', {
      width: 720, height: 540, deviceScaleFactor: 1, mobile: false,
    });
    const tools = page.getByRole('navigation', { name: '작업 도구', exact: true });
    assert.ok(await tools.evaluate(nav => nav.scrollWidth <= nav.clientWidth),
      'All workspace tools must fit without a horizontal scrollbar.');
    const databases = explorer.getByRole('button', { name: '데이터베이스 연결 목록', exact: true });
    const folderAction = explorer.getByRole('button', { name: '연결 폴더 만들기', exact: true });
    const [heading, firstAction] = await Promise.all([databases.boundingBox(), folderAction.boundingBox()]);
    assert.ok(heading && firstAction && await databases.evaluate(button =>
      Array.from(button.children).every(child => child.getBoundingClientRect().right <= button.getBoundingClientRect().right &&
        child.scrollWidth <= child.clientWidth)) &&
      (heading.x + heading.width <= firstAction.x || heading.y + heading.height <= firstAction.y),
    'Database title and count must not overlap the folder action.');
    for (const button of [openLibrary, newBatch]) {
      assert.ok(await button.evaluate(element => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight &&
          [left + 4, right - 4].every(x => [top + 4, bottom - 4].every(y => element.contains(document.elementFromPoint(x, y))));
      }), `${await button.innerText()} must fit the narrow workspace without clipping or overlap.`);
    }
    if (process.env.STACKPORT_TEST_SCREENSHOT) {
      await page.screenshot({ path: path.join(root, 'backup-batch-narrow.png') });
    }
  } finally {
    await metrics.send('Emulation.clearDeviceMetricsOverride');
    await metrics.detach();
  }

  await runs.click();
  await verifyActiveType('백업 실행');
  const history = page.getByRole('region', { name: '백업 실행 기록', exact: true });
  const filters = [
    [history.getByRole('combobox', { name: '프로젝트', exact: true }), projectId],
    [history.getByRole('combobox', { name: '실행 상태', exact: true }), 'failed'],
    [history.getByRole('combobox', { name: '실행 방식', exact: true }), 'scheduled'],
  ];
  for (const [field, value] of filters) await field.selectOption(value);
  const noRuns = history.getByText('선택한 조건의 백업 기록이 없습니다.', { exact: true });
  await noRuns.waitFor();
  assert.equal(await history.getByRole('button', { name: '백업 배치', exact: true }).count(), 0);
  await batches.click();
  await verifyActiveType('백업 배치');
  await emptyHistory.waitFor();
  await runs.click();
  await verifyActiveType('백업 실행');
  await noRuns.waitFor();
  for (const [field, value] of filters) assert.equal(await field.inputValue(), value);
  await batches.click();
  await verifyActiveType('백업 배치');
  await emptyHistory.waitFor();

  const library = page.getByRole('dialog', { name: '백업 배치 템플릿', exact: true });
  const catalog = library.getByRole('region', { name: '템플릿 목록', exact: true });
  const preview = library.getByRole('region', { name: '템플릿 미리보기', exact: true });
  const closeLibrary = library.getByRole('button', { name: '닫기', exact: true });
  const applyTemplate = library.getByRole('button', { name: '배치에 불러오기', exact: true });
  // Exercise a real failed catalog query with one incomplete fixture entry.
  // Keep the dialog open while repairing that entry so retry cannot rely on remount.
  const retry = library.getByRole('button', { name: '목록 다시 불러오기', exact: true });
  const broken = require('node:crypto').randomUUID();
  const metadata = new DatabaseSync(path.join(data, 'workspace.sqlite'));
  try {
    metadata.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    metadata.prepare('INSERT INTO backup_batch_templates(id, revision) VALUES (?,1)').run(broken);
    try {
      metadata.prepare("INSERT INTO backup_batch_template_versions(template_id, revision, recorded_at, reviewed, definition) VALUES (?,1,1,0,'{}')").run(broken);
      await openLibrary.click();
      await library.getByRole('alert').waitFor();
      await retry.waitFor();
      assert.equal(await library.getByRole('status').count(), 0);
    } finally {
      metadata.prepare('DELETE FROM backup_batch_templates WHERE id=?').run(broken);
    }
  } finally { metadata.close(); }
  await retry.click();
  const emptyState = library.getByRole('region', { name: '저장된 템플릿이 없습니다', exact: true });
  const empty = emptyState.getByRole('heading');
  await empty.waitFor();
  assert.equal(await retry.count(), 0);
  assert.equal(await library.getByRole('alert').count(), 0);
  const importTemplate = library.getByRole('button', { name: 'JSON 가져오기', exact: true });
  const emptyCopy = emptyState.getByText('배치를 만든 뒤 ‘템플릿으로 저장’을 선택하세요.', { exact: true });
  const createBatch = library.getByRole('button', { name: '새 배치 만들기', exact: true });
  assert.equal(await importTemplate.count(), 1);
  const [frame, title, state, importAction, closeAction, copy, emptyTitle, createAction] = await Promise.all([
    library.boundingBox(), library.getByRole('heading', { level: 2 }).boundingBox(), emptyState.boundingBox(),
    importTemplate.boundingBox(), closeLibrary.boundingBox(), emptyCopy.boundingBox(), empty.boundingBox(), createBatch.boundingBox(),
  ]);
  assert.ok(frame && title && state && importAction && closeAction && copy && emptyTitle && createAction && frame.height <= 225 &&
    title.x >= frame.x + 16 && closeAction.y + closeAction.height <= state.y &&
    state.x >= frame.x + 16 && state.x + state.width <= frame.x + frame.width - 16 &&
    Math.abs(emptyTitle.x - copy.x) <= 1 &&
    importAction.y >= state.y + state.height && createAction.y === importAction.y &&
    importAction.x >= frame.x + 16 && importAction.x + importAction.width < createAction.x &&
    closeAction.x + closeAction.width <= frame.x + frame.width - 16 &&
    createAction.x + createAction.width <= frame.x + frame.width - 16 &&
    createAction.y + createAction.height < frame.y + frame.height,
  `The empty library keeps editing and import aligned below the explanation. ${JSON.stringify({ frame, title, state, importAction, closeAction, copy, emptyTitle, createAction })}`);
  assert.equal(await importTemplate.isEnabled(), true);
  assert.equal(await library.getByRole('combobox').count(), 0);
  assert.equal(await applyTemplate.count(), 0);
  if (process.env.STACKPORT_TEST_SCREENSHOT) {
    await library.screenshot({ path: path.join(root, 'backup-template-empty.png') });
  }
  async function verifyNarrowLibrary(primary, screenshot) {
    const emptyMetrics = await page.context().newCDPSession(page);
    try {
      await emptyMetrics.send('Emulation.setDeviceMetricsOverride', {
        width: 350, height: 300, deviceScaleFactor: 1, mobile: false,
      });
      const [narrowFrame, narrowImport, narrowPrimary] = await Promise.all([
        library.boundingBox(), importTemplate.boundingBox(), primary.boundingBox(),
      ]);
      assert.ok(narrowFrame && narrowImport && narrowPrimary && narrowFrame.x >= 16 && narrowFrame.width <= 318 &&
        narrowImport.x >= narrowFrame.x + 16 && narrowImport.y + narrowImport.height <= narrowFrame.y + narrowFrame.height &&
        narrowPrimary.x + narrowPrimary.width <= narrowFrame.x + narrowFrame.width - 16 &&
        narrowPrimary.y + narrowPrimary.height <= narrowFrame.y + narrowFrame.height &&
        narrowImport.y === narrowPrimary.y && narrowImport.x + narrowImport.width < narrowPrimary.x);
      assert.ok(await emptyState.evaluate(section => section.scrollWidth <= section.clientWidth));
      assert.ok(await emptyCopy.getByText('‘템플릿으로 저장’을', { exact: true }).evaluate(label =>
        label.getBoundingClientRect().height <= parseFloat(getComputedStyle(label).lineHeight) + 1),
      'Keep the quoted action and its Korean particle on the same line.');
      if (process.env.STACKPORT_TEST_SCREENSHOT) {
        await library.screenshot({ path: path.join(root, screenshot) });
      }
    } finally {
      await emptyMetrics.send('Emulation.clearDeviceMetricsOverride');
      await emptyMetrics.detach();
    }
  }
  await verifyNarrowLibrary(createBatch, 'backup-template-empty-narrow.png');
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await verifyNarrowLibrary(createBatch, 'backup-template-empty-narrow-dark.png');
  } finally {
    await page.emulateMedia({ colorScheme: null });
  }
  await page.keyboard.press('Escape');
  await library.waitFor({ state: 'hidden' });
  assert.equal(await openLibrary.evaluate(trigger => trigger === document.activeElement), true);

  await openLibrary.click();
  await createBatch.press('Enter');
  await library.waitFor({ state: 'hidden' });
  const batchEditor = view.getByRole('form', { name: '새 백업 배치', exact: true });
  const batchName = batchEditor.getByRole('textbox', { name: '배치 이름', exact: true });
  await batchName.and(page.locator(':focus')).waitFor();
  await batchName.fill('저장 전 배치');
  const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
  const search = palette.getByRole('combobox', { name: '명령 검색', exact: true });
  async function openTemplateCommand() {
    await page.keyboard.press('Control+Shift+P');
    await search.fill('백업 배치 템플릿');
    await palette.getByRole('option', { name: /백업 배치 템플릿/ }).waitFor();
    await search.press('Enter');
    await library.waitFor();
  }
  await runs.click();
  await verifyActiveType('백업 실행');
  await openTemplateCommand();
  const returnToEditor = library.getByRole('button', { name: '배치 편집으로 돌아가기', exact: true });
  await returnToEditor.waitFor();
  await verifyNarrowLibrary(returnToEditor, 'backup-template-editing-narrow.png');
  await returnToEditor.click();
  await batchName.and(page.locator(':focus')).waitFor();
  await verifyActiveType('백업 배치');
  assert.equal(await batchName.inputValue(), '저장 전 배치');
  await batchEditor.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByRole('button', { name: '작업 공간으로', exact: true }).click();
  await types.waitFor({ state: 'hidden' });
  await openTemplateCommand();
  await createBatch.waitFor();
  await closeLibrary.click();
  await verifyActiveType('백업 배치');

  const template = await save('주간 백업 배치', [first, second]);
  const task = { kind: 'backup_batch_template', template_id: template.id };
  const developmentTemplate = await save('개발 백업 배치', [first, second]);
  const longTemplateName = '매주 운영 백업과 검증용 데이터베이스 스냅샷을 보관하는 장기 보존 백업 배치';
  const longTemplate = await save(longTemplateName, [first, second]);
  await openLibrary.click();
  const weekly = catalog.getByRole('button', { name: /^주간 백업 배치 / });
  await weekly.waitFor();
  await preview.getByRole('heading', { level: 3 }).waitFor();
  const entries = catalog.getByRole('listitem').getByRole('button');
  const pressed = entries.and(page.locator('[aria-pressed="true"]'));
  const versionSelect = preview.getByRole('combobox', { name: '버전 이력' });
  await pressed.and(page.locator(':focus')).waitFor();
  const initialName = await pressed.getAttribute('title');
  async function moveFocus(key, index) {
    await page.keyboard.press(key);
    await entries.nth(index).and(page.locator(':focus')).waitFor();
    assert.equal(await entries.and(page.locator('[tabindex="0"]')).count(), 1);
    assert.equal(await entries.nth(index).getAttribute('tabindex'), '0');
    assert.equal(await pressed.getAttribute('title'), initialName);
    assert.ok(await preview.getByRole('heading', { name: initialName, exact: true }).isVisible());
  }
  await moveFocus('End', 2);
  await moveFocus('ArrowDown', 2);
  await moveFocus('ArrowUp', 1);
  await moveFocus('Home', 0);
  await moveFocus('ArrowUp', 0);
  await moveFocus('ArrowDown', 1);
  await page.keyboard.press('Tab');
  await versionSelect.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Shift+Tab');
  await pressed.and(page.locator(':focus')).waitFor();
  const longEntry = catalog.getByRole('button', { name: new RegExp(`^${longTemplateName} `) });
  assert.equal(await longEntry.getAttribute('title'), longTemplateName);
  assert.ok(await longEntry.locator('strong').evaluate(label =>
    label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis'));
  await longEntry.press('Enter');
  await preview.getByRole('heading', { name: longTemplateName, exact: true }).waitFor();
  await weekly.press('Enter');
  await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
  assert.equal(await weekly.getAttribute('aria-pressed'), 'true');
  const find = catalog.getByRole('button', { name: '템플릿 검색', exact: true });
  const query = catalog.getByRole('searchbox', { name: '템플릿 이름 검색', exact: true });
  await page.keyboard.press('Control+f');
  await query.and(page.locator(':focus')).waitFor();
  for (const text of ['PRIVATE_LABEL', 'fixture-detail-excluded-from-favorites', '즐겨찾기 계획', 'PROD']) {
    await query.fill(text);
    await preview.getByText('검색한 이름과 일치하는 템플릿이 없습니다.').waitFor();
    assert.ok(await applyTemplate.isDisabled());
    assert.equal(await catalog.getByRole('listitem').count(), 0);
    assert.equal(await library.getByRole('button', { name: 'JSON 내보내기' }).count(), 0);
  }
  await query.fill('배치  개발');
  assert.equal(await catalog.getByRole('listitem').count(), 1);
  assert.ok(await applyTemplate.isDisabled());
  await query.press('Tab');
  await entries.and(page.locator(':focus')).waitFor();
  assert.ok(await applyTemplate.isDisabled());
  await page.keyboard.press('Shift+Tab');
  await query.and(page.locator(':focus')).waitFor();
  await query.press('Enter');
  await preview.getByRole('heading', { name: '개발 백업 배치', exact: true }).waitFor();
  assert.ok(await applyTemplate.isEnabled());
  await query.press('Escape');
  await find.and(page.locator(':focus')).waitFor();
  assert.equal(await catalog.getByRole('listitem').count(), 3);
  await weekly.click();
  await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
  assert.equal(await weekly.getAttribute('tabindex'), '0');
  assert.equal(await versionSelect.locator('option:checked').textContent(), `v${template.revision} · 최신`);
  const plans = preview.getByRole('list', { name: '백업 계획 2개', exact: true });
  const tools = preview.getByRole('group', { name: '선택한 템플릿 작업', exact: true });
  await plans.waitFor();
  assert.equal(await plans.getByText('PROD', { exact: true }).isVisible(), true);
  assert.equal(await plans.getByText('DEV', { exact: true }).isVisible(), true);
  const [planList, toolGroup] = await Promise.all([plans.boundingBox(), tools.boundingBox()]);
  assert.ok(planList && toolGroup && planList.y + planList.height <= toolGroup.y,
    'The selected version shows its backup plans before utility actions.');
  const picker = catalog.getByRole('combobox', { name: '템플릿 목록', exact: true });
  assert.equal(await picker.isVisible(), false);
  const recordedAt = preview.locator('time');
  assert.equal(await recordedAt.getAttribute('datetime'), new Date(template.recorded_at * 1000).toISOString());
  assert.equal(await recordedAt.isVisible(), true);
  if (process.env.STACKPORT_TEST_SCREENSHOT) {
    await library.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  }
  const client = await page.context().newCDPSession(page);
  try {
    const previewContent = preview.locator('.backup-template-preview-content');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 840, height: 300, deviceScaleFactor: 1, mobile: false,
    });
    const [versionBefore, applyBefore] = await Promise.all([versionSelect.boundingBox(), applyTemplate.boundingBox()]);
    const desktopScroll = await previewContent.evaluate(pane => {
      pane.scrollTop = pane.scrollHeight;
      return pane.scrollTop;
    });
    assert.ok(desktopScroll > 0, 'Only the selected template content needs to scroll in a short desktop window.');
    assert.deepEqual(await versionSelect.boundingBox(), versionBefore);
    assert.deepEqual(await applyTemplate.boundingBox(), applyBefore);

    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 620, height: 300, deviceScaleFactor: 1, mobile: false,
    });
    await longEntry.click();
    await preview.getByRole('heading', { name: longTemplateName, exact: true }).waitFor();
    assert.ok(await previewContent.evaluate(el => {
      const box = el.getBoundingClientRect();
      el.scrollTop = el.scrollHeight;
      return box.height >= 48 && el.scrollTop > 0 && box.bottom <= el.parentElement.getBoundingClientRect().bottom + 1;
    }), 'A long name must leave a scrollable plan preview on short desktop displays.');
    await weekly.click();
    await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 540, height: 450, deviceScaleFactor: 1, mobile: false,
    });
    const [list, details, action, importing] = await Promise.all([
      catalog.boundingBox(), preview.boundingBox(), applyTemplate.boundingBox(), importTemplate.boundingBox(),
    ]);
    assert.ok(list && details && action && importing && details.y >= list.y + list.height &&
      action.y + action.height <= 450 && importing.y + importing.height <= 450,
      'The narrow template library stacks panes and keeps the footer action visible.');
    assert.equal(await catalog.evaluate(list => getComputedStyle(list).overflowY), 'visible',
      'The narrow catalog scrolls with the preview.');
    assert.equal(await weekly.isVisible(), false);
    assert.equal(await picker.inputValue(), template.id);
    await find.click();
    await query.fill('개발');
    assert.equal(await picker.inputValue(), '');
    assert.equal(await picker.locator('option:enabled').count(), 1);
    assert.ok(await applyTemplate.isDisabled());
    await picker.selectOption(developmentTemplate.id);
    await preview.getByRole('heading', { name: '개발 백업 배치', exact: true }).waitFor();
    assert.ok(await applyTemplate.isEnabled());
    if (process.env.STACKPORT_TEST_SCREENSHOT) {
      await library.screenshot({ path: path.join(root, 'backup-template-search.png') });
    }
    await catalog.getByRole('button', { name: '검색 닫기', exact: true }).click();
    assert.equal(await picker.inputValue(), developmentTemplate.id);
    await picker.selectOption(longTemplate.id);
    await preview.getByRole('heading', { name: longTemplateName, exact: true }).waitFor();
    await picker.selectOption(template.id);
    await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
    const [label, select] = await Promise.all([catalog.getByRole('heading').boundingBox(), picker.boundingBox()]);
    assert.ok(label && select && select.x >= label.x + label.width && select.y <= label.y &&
      select.y + select.height >= label.y + label.height && list.height <= 60,
      'The narrow catalog leaves space for the template preview.');
    const narrowScroll = await catalog.evaluate(pane => {
      pane.parentElement.scrollTop = pane.parentElement.scrollHeight;
      return pane.parentElement.scrollTop;
    });
    assert.ok(narrowScroll > 0, 'The narrow template preview can scroll.');
    assert.deepEqual(await picker.boundingBox(), select, 'The template picker stays visible while scrolling.');
    assert.deepEqual(await applyTemplate.boundingBox(), action, 'The apply button stays visible while scrolling.');
    await picker.selectOption(longTemplate.id);
    await preview.getByRole('heading', { name: longTemplateName, exact: true }).waitFor();
    assert.equal(await catalog.evaluate(pane => pane.parentElement.scrollTop), 0,
      'Switching templates should return to the name and version in the stacked preview.');
    await picker.selectOption(template.id);
    await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    if (process.env.STACKPORT_TEST_SCREENSHOT) {
      await library.screenshot({ path: path.join(root, 'backup-template-narrow.png') });
    }
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 350, height: 420, deviceScaleFactor: 1, mobile: false,
    });
    await picker.selectOption(longTemplate.id);
    await preview.getByRole('heading', { name: longTemplateName, exact: true }).waitFor();
    for (const control of [library, picker, closeLibrary, importTemplate, applyTemplate]) {
      assert.ok(await control.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= 16 && box.right <= innerWidth - 16 && box.top >= 0 && box.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth + 1;
      }), 'A long template name should leave the close, import and apply controls inside the narrow dialog.');
    }
    const [savedAt, historyField] = await Promise.all([
      recordedAt.boundingBox(), preview.locator('label.field').boundingBox(),
    ]);
    assert.ok(savedAt && historyField && savedAt.x + savedAt.width <= historyField.x &&
      savedAt.y >= historyField.y && savedAt.y + savedAt.height <= historyField.y + historyField.height,
      'The save time and version selector share one row below the template title.');
    assert.ok(await preview.getByRole('heading', { name: longTemplateName, exact: true }).evaluate(heading => {
      const range = document.createRange();
      const name = heading.firstChild;
      const index = name.textContent.indexOf('데이터베이스');
      range.setStart(name, index);
      range.setEnd(name, index + '데이터베이스'.length);
      return range.getClientRects().length === 1;
    }), 'A Korean word that fits stays on a single line.');
    if (process.env.STACKPORT_TEST_SCREENSHOT) {
      await library.screenshot({ path: path.join(root, 'backup-template-long-dark.png') });
    }
    await picker.selectOption(template.id);
    await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
  } finally {
    await page.emulateMedia({ colorScheme: null });
    await client.send('Emulation.clearDeviceMetricsOverride');
    await client.detach();
  }
  await library.getByRole('button', { name: '주간 백업 배치 프로젝트 즐겨찾기', exact: true }).click();
  await library.getByRole('button', { name: '주간 백업 배치 프로젝트 즐겨찾기', exact: true, pressed: true }).waitFor();
  await closeLibrary.click();
  await library.waitFor({ state: 'hidden' });
  assert.equal(await openLibrary.evaluate(trigger => trigger === document.activeElement), true);
  await personal.click();
  await openLibrary.click();
  await weekly.click();
  await library.getByRole('button', { name: '주간 백업 배치 개인 즐겨찾기', exact: true }).click();
  await library.getByRole('button', { name: '주간 백업 배치 개인 즐겨찾기', exact: true, pressed: true }).waitFor();
  await closeLibrary.click();
  const batch = await resolve(task, 'project');
  assert.equal(batch.revision, template.revision);
  assert.deepEqual(await resolve(plan, 'project'), { name: first.profile.name, engine: 'sqlite' });
  assert.doesNotMatch(JSON.stringify(await list()), /fixture-detail-excluded|batch-gui|snapshot-/);

  await page.keyboard.press('Control+Shift+P');
  await search.fill('주간 백업 배치');
  await palette.getByRole('option', { name: /주간 백업 배치.*(?:개인.*프로젝트|프로젝트.*개인)/ }).waitFor();
  await search.press('Enter');
  const revision = library.getByRole('combobox', { name: '버전 이력', exact: true });
  await revision.waitFor();
  assert.equal(await revision.inputValue(), String(template.revision));
  assert.equal(await page.getByRole('form', { name: '새 백업 배치' }).count(), 0);
  await closeLibrary.click();

  await newBatch.click();
  await batchName.fill('즐겨찾기 확인 전 초안');
  await explorer.getByRole('button', { name: '개인 즐겨찾기 주간 백업 배치 열기', exact: true }).click();
  await revision.waitFor();
  assert.equal(await revision.inputValue(), String(template.revision));
  const replace = page.getByRole('alertdialog', { name: '편집 중인 배치를 바꿀까요?', exact: true });
  const keep = replace.getByRole('button', { name: '현재 배치 유지', exact: true });
  await applyTemplate.click();
  await keep.and(page.locator(':focus')).waitFor();
  if (process.env.STACKPORT_TEST_SCREENSHOT) {
    await replace.screenshot({ path: path.join(root, 'backup-template-replace.png') });
  }
  await keep.press('Enter');
  await applyTemplate.and(page.locator(':focus')).waitFor();
  await closeLibrary.click();
  assert.equal(await batchName.inputValue(), '즐겨찾기 확인 전 초안');
  await batchName.fill('');
  const parallel = batchEditor.getByLabel('배치 동시 실행 한도');
  await parallel.selectOption('2');
  await openLibrary.click();
  await weekly.click();
  await applyTemplate.click();
  await keep.press('Escape');
  await applyTemplate.and(page.locator(':focus')).waitFor();
  await closeLibrary.click();
  assert.equal(await parallel.inputValue(), '2');
  await openLibrary.click();
  await weekly.click();
  await applyTemplate.click();
  await replace.getByRole('button', { name: '변경 사항 버리고 불러오기', exact: true }).click();
  await batchName.and(page.locator(':focus')).waitFor();
  assert.equal(await batchName.inputValue(), template.definition.name);
  assert.equal(await parallel.inputValue(), '1');
  await batchEditor.getByRole('checkbox', { name: /^즐겨찾기 계획/, checked: true }).waitFor();
  // A reverted edit is no longer a draft that needs replacement approval.
  await batchName.fill('수정 후 원래대로');
  await batchName.fill(template.definition.name);
  await openLibrary.click();
  await catalog.getByRole('button', { name: /^개발 백업 배치 / }).click();
  await applyTemplate.click();
  await batchName.and(page.locator(':focus')).waitFor();
  assert.equal(await batchName.inputValue(), developmentTemplate.definition.name);
  await batchEditor.getByRole('button', { name: '닫기', exact: true }).click();

  const changed = await save('교차 프로젝트 배치', [first, outside], [template.id, template.revision]);
  await assert.rejects(resolve(task, 'project'), /찾을 수 없습니다/);
  assert.equal((await resolve(task, 'personal')).revision, changed.revision);
  await assert.rejects(command('set_workspace_favorite', { ...scopeArgs(task), present: true }), /이 프로젝트의 백업 계획으로/);
  const identical = await save(changed.definition.name, [first, outside], [changed.id, changed.revision]);
  await openLibrary.click();
  await catalog.getByRole('button', { name: /^교차 프로젝트 배치 v3 / }).click();
  await preview.getByRole('heading', { name: changed.definition.name, exact: true }).waitFor();
  await verifyTemplateVersions(page, library, preview, versionSelect, identical.id);
  await applyTemplate.click();
  await batchName.and(page.locator(':focus')).waitFor();
  assert.equal(await batchName.inputValue(), template.definition.name);
  await batchEditor.getByRole('checkbox', { name: /^보조 계획/, checked: true }).waitFor();
  await batchEditor.getByRole('button', { name: '닫기', exact: true }).click();
  assert.deepEqual((await command('backup_batch_template_history', { id: identical.id })).map(v => v.revision), [3, 2, 1]);
  await command('delete_profile', { id: first.profile.id });
  assert.equal((await list()).some(favorite => favorite.target.kind === 'backup_plan'), false);
  assert.equal((await command('list_backup_batches', { before: null })).entries.length, 0);
  for (const { folder } of [first, second, outside]) assert.deepEqual(fs.readdirSync(folder), []);
}

async function verifyTemplateVersions(page, library, preview, select, id) {
  const comparison = preview.getByRole('region', { name: '버전 비교', exact: true });
  const toggle = comparison.getByRole('button', { name: /버전 비교/ });
  const baseline = comparison.getByRole('combobox', { name: '비교 기준', exact: true });
  const changes = comparison.getByRole('list', { name: '버전별 변경 내용', exact: true });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  // Force a read error in this isolated fixture only after the version list has loaded.
  const metadata = new DatabaseSync(path.join(data, 'workspace.sqlite'));
  try {
    metadata.exec('PRAGMA busy_timeout=5000');
    const { definition } = metadata.prepare('SELECT definition FROM backup_batch_template_versions WHERE template_id=? AND revision=2').get(id);
    const edit = metadata.prepare('UPDATE backup_batch_template_versions SET definition=? WHERE template_id=? AND revision=2');
    edit.run('{}', id);
    const retry = preview.getByRole('button', { name: '다시 시도', exact: true });
    const apply = library.getByRole('button', { name: '배치에 불러오기', exact: true });
    try {
      // Choosing a broken version is different from only comparing against it.
      await select.selectOption('2');
      await retry.waitFor();
      assert.match(await preview.getByRole('alert').innerText(), /교차 프로젝트 배치 · v2/);
      assert.equal(await apply.isDisabled(), true);
      assert.equal(await preview.getByRole('group', { name: '선택한 템플릿 작업' }).count(), 0);
      assert.equal(await select.count(), 0);
      await library.screenshot({ path: path.join(root, 'backup-template-retry.png') });
      await page.keyboard.press('Control+f');
      const search = library.getByLabel('템플릿 이름 검색', { exact: true });
      await search.fill('일치하지 않는 템플릿');
      assert.equal(await retry.count(), 0);
      assert.equal(await apply.isDisabled(), true);
      await search.press('Escape');
      await retry.click();
      await retry.waitFor();
      assert.equal(await apply.isDisabled(), true);
    } finally { edit.run(definition, id); }
    await retry.click();
    await select.waitFor();
    assert.equal(await select.inputValue(), '2');
    assert.equal(await apply.isEnabled(), true);
    assert.equal(await preview.getByRole('alert').count(), 0);
    await select.selectOption('3');
    await page.waitForFunction(() => document.querySelector('.backup-template-preview-heading select:enabled')?.value === '3');
    edit.run('{}', id);
    try {
      await toggle.press('Enter');
      await comparison.getByRole('alert').waitFor();
      assert.equal(await select.inputValue(), '3');
    } finally { edit.run(definition, id); }
  } finally { metadata.close(); }
  await comparison.getByRole('button', { name: '다시 시도', exact: true }).click();
  await comparison.getByText('두 버전의 배치 설정과 계획이 같습니다.').waitFor();
  assert.equal(await baseline.inputValue(), '2');
  assert.equal(await baseline.locator('option').count(), 2);
  await baseline.selectOption('1');
  await changes.waitFor();
  assert.equal(await select.inputValue(), '3');
  assert.equal(await changes.getByRole('listitem').count(), 3);
  assert.match(await changes.innerText(), /주간 백업 배치 → 교차 프로젝트 배치/);
  assert.match(await changes.innerText(), /제외\s*보조 계획/);
  assert.match(await changes.innerText(), /추가\s*다른 계획/);
  assert.doesNotMatch(await comparison.textContent(), /fixture-detail-excluded|PRIVATE_LABEL/);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'light');
  await library.screenshot({ path: path.join(root, 'backup-template-comparison.png') });
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 775, deviceScaleFactor: 1, mobile: false });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    for (const area of [library, comparison, changes]) {
      assert.ok(await area.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    }
    await library.screenshot({ path: path.join(root, 'backup-template-comparison-narrow.png') });
    await select.selectOption('1');
    await preview.getByRole('heading', { name: '주간 백업 배치', exact: true }).waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await changes.count(), 0);
    await toggle.click();
    await changes.waitFor();
    assert.equal(await baseline.inputValue(), '2');
    assert.match(await changes.innerText(), /추가\s*보조 계획/);
    assert.match(await changes.innerText(), /제외\s*다른 계획/);
    assert.equal(await select.inputValue(), '1');
  } finally {
    await page.emulateMedia({ colorScheme: null });
    await client.send('Emulation.clearDeviceMetricsOverride');
    await client.detach();
  }
}

async function verifyEmail(page, command, view, result, prepare) {
  const commands = [];
  const server = createTcpServer(socket => {
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    socket.write('220 fixture\r\n');
    let pending = '';
    socket.on('data', chunk => {
      pending += chunk;
      const lines = pending.split('\r\n');
      pending = lines.pop();
      for (const line of lines) {
        commands.push(line);
        socket.write('250-fixture\r\n250 AUTH PLAIN\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const email = page.getByRole('dialog', { name: '백업 결과 이메일', exact: true });
  const openEmail = view.getByRole('button', { name: '백업 결과 이메일', exact: true });
  const password = 'stackport-fixture-smtp-password';
  try {
    assert.equal((await command('backup_email_settings')).enabled, false);
    await openEmail.click();
    await email.getByLabel('SMTP 서버', { exact: true }).fill('127.0.0.1');
    await email.getByLabel('연결 보안').selectOption('starttls');
    assert.equal(await email.getByLabel('SMTP 포트').inputValue(), '587');
    await email.getByLabel('SMTP 포트').fill(String(server.address().port));
    await email.getByLabel('보내는 주소').fill('sender@example.invalid');
    await email.getByLabel('받는 주소').fill('recipient@example.invalid');
    await email.getByLabel('SMTP 사용자 이름').fill('smtp-fixture');
    await email.getByLabel('SMTP 암호', { exact: true }).fill(password);
    await email.getByLabel('결과 요약 JSON 첨부').check();
    await email.getByLabel('배치 결과 이메일 전송').check();
    await email.getByRole('button', { name: '저장', exact: true }).click();
    await email.getByText('이메일 설정을 저장했습니다.', { exact: true }).waitFor();
    const saved = await command('backup_email_settings');
    assert.equal(saved.password_saved, true);
    assert.equal(saved.configuration.attach_result, true);
    assert.equal(JSON.stringify(saved).includes(password), false);
    assert.equal(await email.getByLabel('SMTP 암호', { exact: true }).inputValue(), '');
    await email.getByRole('button', { name: '닫기', exact: true }).click();

    await (await prepare('암호화 없는 SMTP 거부')).click();
    await result.getByText('암호화 없는 SMTP 거부', { exact: true }).waitFor();
    await result.getByText('성공', { exact: true }).waitFor();
    await result.getByText(/이메일 전송 실패.*TLS/).waitFor();
    assert.deepEqual(commands, ['EHLO localhost']);

    await openEmail.click();
    await email.getByLabel('배치 결과 이메일 전송').uncheck();
    await email.getByLabel('저장한 암호 삭제').check();
    await email.getByRole('button', { name: '저장', exact: true }).click();
    await email.getByText('이메일 설정을 저장했습니다.', { exact: true }).waitFor();
    assert.equal((await command('backup_email_settings')).password_saved, false);
    assert.equal(await email.getByRole('alert').count(), 0);
    await email.getByRole('button', { name: '닫기', exact: true }).click();
  } finally {
    try {
      const current = await command('backup_email_settings');
      if (current.enabled || current.password_saved) await command('save_backup_email_settings', {
        input: { revision: current.revision, configuration: null, enabled: false, clear_password: true },
      });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
