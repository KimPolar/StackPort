/* Windows desktop test. The runner restarts StackPort between prepare and resume. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chooseDatabase } = require('./database-picker.cjs');
const { withSecondDesktopInstance } = require('./desktop-instance.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const phase = process.env.STACKPORT_BACKUP_TEST_PHASE;
const fixtureFile = root && path.join(root, 'schedule.json');
if (!root || !['prepare', 'resume', 'calendar', 'retry', 'cancel', 'timeout', 'concurrency', 'skip', 'history', 'validate', 'names'].includes(phase)) {
  throw new Error('Set the isolated root and backup test phase.');
}

const source = path.join(root, '예약 원본.sqlite');
const output = path.join(root, '예약 백업');
const displaced = path.join(root, '일시적으로 연결 해제한 폴더');

function dateInput(seconds) {
  const local = new Date(seconds * 1000);
  return new Date(local.getTime() - local.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace(/:00$/, '');
}

function verifySnapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('SELECT value FROM items WHERE id=1').get().value, '예약 검증 값');
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='item_value'").get().n, 1);
  } finally { db.close(); }
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const page = browser.contexts().flatMap(context => context.pages())[0];
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const dialog = page.getByRole('dialog', { name: 'SQLite 백업 계획', exact: true });
  const history = dialog.getByRole('region', { name: '백업 실행 이력', exact: true });
  const instance = page.locator('#workspace-status');
  const openPlan = async () => {
    await page.getByRole('button', { name: '백업', exact: true }).click();
    await page.getByRole('dialog', { name: 'SQLite 백업', exact: true }).getByRole('button', { name: '백업 계획' }).click();
    await dialog.getByLabel('저장 폴더').waitFor();
  };
  const state = profileId => command('sqlite_backup_plan', { profileId });
  const storeRun = run => {
    assert.equal(run.status, 'succeeded');
    assert.ok(run.size_bytes > 0);
    assert.equal(run.expires_at - run.finished_at, 7 * 86_400);
    assert.match(path.basename(run.path), /^fixture-\d{8}T\d{6}Z-[\da-f-]{36}\.sqlite$/);
    const file = path.join(output, path.basename(run.path));
    assert.equal(run.artifact.sha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    assert.match(run.artifact.engine_version, /^\d+\.\d+\.\d+$/);
    verifySnapshot(file);
  };

  try {
    if (phase !== 'resume') {
      fs.mkdirSync(output);
      const db = new DatabaseSync(source);
      try {
        db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); CREATE INDEX item_value ON items(value); INSERT INTO items VALUES(1,'예약 검증 값');");
        assert.ok(fs.existsSync(source + '-wal'));
        await page.getByRole('button', { name: '새 프로젝트' }).click();
        await page.getByLabel('이름', { exact: true }).fill('SQLite 예약 검증');
        await page.getByRole('button', { name: '저장', exact: true }).click();
        await chooseDatabase(page, 'SQLite');
        await page.getByLabel('이름', { exact: true }).fill('예약 백업 원본');
        await page.getByLabel('SQLite 파일 경로').fill(source);
        await page.getByRole('button', { name: '저장', exact: true }).click();
        await page.getByRole('dialog', { name: 'SQLite 연결 추가', exact: true }).waitFor({ state: 'hidden' });
        const [project] = await command('list_projects');
        const [profile] = await command('list_profiles', { projectId: project.id });
        await openPlan();
        await dialog.getByLabel('저장 폴더').fill(output);
        await dialog.getByRole('button', { name: '용량 확인' }).click();
        const capacity = dialog.getByText(/예상 크기/);
        const capacityError = dialog.getByRole('alert');
        await capacity.or(capacityError).first().waitFor();
        if (await capacityError.isVisible()) throw new Error(await capacityError.innerText());
        assert.match(await capacity.innerText(), /사용 가능/);
        await dialog.getByLabel('파일 이름 접두어').fill('fixture');
        await dialog.getByLabel('보존 기간 (일)').fill('7');
        if (phase === 'names') {
          await verifyFileNames(page, dialog, history, state, profile.id);
          assert.deepEqual(errors, []);
          return;
        }
        if (phase === 'validate') {
          await verifyPlanValidation(dialog, () => state(profile.id));
          assert.deepEqual(errors, []);
          return;
        }
        if (phase === 'history') {
          await verifyWorkspaceHistory(page, dialog, command, profile);
          assert.deepEqual(errors, []);
          return;
        }
        if (phase === 'concurrency') {
          await verifyConcurrency(dialog, history, command, project.id, profile.id);
          assert.deepEqual(errors, []);
          return;
        }
        if (phase === 'cancel' || phase === 'timeout') {
          const due = await scheduleLargeBackup(db, dialog, phase === 'timeout' ? 1 : 0);
          const verify = phase === 'cancel' ? verifyCancellation : verifyTimeout;
          await verify(db, dialog, history, instance, () => state(profile.id), due);
          assert.deepEqual(errors, []);
          return;
        }
        if (phase === 'calendar' || phase === 'retry') {
          const verify = phase === 'calendar' ? verifyCalendarPlan : verifyRetryPlan;
          await verify(dialog, history, () => state(profile.id), storeRun);
          assert.deepEqual(errors, []);
          return;
        }
        if (phase === 'skip') {
          await verifySkippedCalendarPlan(dialog, history, instance, () => state(profile.id), storeRun);
          assert.deepEqual(errors, []);
          return;
        }
        await dialog.getByLabel('실행 주기').selectOption('once');
        const due = Math.floor(Date.now() / 1000) + 20;
        await dialog.getByLabel('첫 실행 (이 장치 시각)').fill(dateInput(due));
        await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
        await dialog.getByRole('status').getByText('백업 계획을 저장했습니다.').waitFor();
        assert.equal((await state(profile.id)).plan.next_at, due);
        await dialog.getByRole('button', { name: '지금 백업', exact: true }).click();
        await history.getByText(/무결성 검사 통과 · 수동 실행/).waitFor();
        const beforeExit = await state(profile.id);
        assert.equal(beforeExit.runs.length, 1);
        storeRun(beforeExit.runs[0]);
        assert.equal(beforeExit.plan.next_at, due);
        fs.writeFileSync(fixtureFile, JSON.stringify({ projectId: project.id, profileId: profile.id, due }));
      } finally { db.close(); }
      console.log('Recorded a one-shot plan, checked capacity and created a verified WAL snapshot manually.');
    } else {
      const { projectId, profileId, due } = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
      assert.ok(Date.now() / 1000 >= due);
      await openPlan();
      await history.getByText(/무결성 검사 통과 · 예약 실행/).waitFor();
      const resumed = await state(profileId);
      assert.equal(resumed.plan.next_at, null);
      assert.equal(resumed.runs.length, 2);
      const scheduled = resumed.runs.find(run => run.trigger_kind === 'scheduled');
      assert.ok(scheduled.started_at >= due);
      storeRun(scheduled);
      const restored = path.join(root, '복원 검증.sqlite');
      const preview = await command('preview_sqlite_restore', { projectId, source: scheduled.path, destination: restored });
      const recovery = await command('restore_sqlite', { token: preview.token, confirmed: true });
      assert.equal(recovery.integrity, 'ok');
      assert.equal(recovery.sha256, preview.sha256);
      verifySnapshot(restored);

      await dialog.getByRole('checkbox', { name: '예약 실행', exact: true }).check();
      await dialog.getByLabel('첫 실행 (이 장치 시각)').fill(dateInput(Math.floor(Date.now() / 1000) + 7));
      await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
      await dialog.getByRole('status').getByText('백업 계획을 저장했습니다.').waitFor();
      fs.renameSync(output, displaced);
      await history.getByText(/실패 · 예약 실행/).waitFor();
      await instance.getByText('SQLite 예약 백업 실패', { exact: true }).waitFor();
      const failed = await state(profileId);
      assert.equal(failed.plan.retry_at, failed.runs[0].finished_at + 60);
      assert.equal(fs.readdirSync(displaced).length, 2);
      fs.renameSync(displaced, output);
      await history.getByText(/무결성 검사 통과 · 자동 재시도/).waitFor({ timeout: 75000 });
      const retried = await state(profileId);
      assert.equal(retried.plan.retry_at, null);
      assert.equal(retried.runs.length, 4);
      storeRun(retried.runs[0]);
      assert.equal(fs.readdirSync(output).length, 3);
      await instance.getByText('SQLite 예약 백업 완료', { exact: true }).waitFor();
      console.log('Ran the missed one-shot after restart once, restored it, reported a failed run and retried it successfully after one minute.');

      const artifactRun = retried.runs[0];
      const file = path.join(output, path.basename(artifactRun.path));
      const original = fs.readFileSync(file);
      const details = history.locator('details').filter({ hasText: '자동 재시도' });
      await details.locator('summary').click();
      await details.getByText(artifactRun.artifact.sha256, { exact: true }).waitFor();
      await details.getByRole('button', { name: '파일 지문 확인' }).click();
      await details.getByRole('status').getByText(/생성 당시 기록과 일치/).waitFor();
      assert.equal(await details.getByRole('button', { name: '만료 파일 삭제' }).count(), 0);
      await assert.rejects(command('preview_sqlite_backup_removal', { profileId, runId: artifactRun.id }), /보존 기간/);
      const metadata = new DatabaseSync(path.join(root, 'workspace', 'workspace.sqlite'));
      try { metadata.prepare('UPDATE backup_runs SET expires_at=0 WHERE id=?').run(artifactRun.id); }
      finally { metadata.close(); }
      await dialog.getByRole('button', { name: '만료 파일', exact: true }).click();
      await details.locator('summary').waitFor();
      if (await details.getAttribute('open') === null) await details.locator('summary').click();

      const remove = details.getByRole('button', { name: '만료 파일 삭제' });
      const approval = page.getByRole('dialog', { name: '만료 백업 영구 삭제', exact: true });
      await remove.click();
      await approval.getByText(file, { exact: true }).waitFor();
      await approval.getByText(artifactRun.artifact.sha256, { exact: true }).waitFor();
      await approval.getByRole('button', { name: '취소', exact: true }).click();
      assert.deepEqual(fs.readFileSync(file), original);

      await remove.click();
      await approval.getByRole('button', { name: '영구 삭제', exact: true }).waitFor();
      const changed = Buffer.from(original);
      changed[changed.length - 1] ^= 1;
      fs.writeFileSync(file, changed);
      await approval.getByRole('button', { name: '영구 삭제', exact: true }).click();
      await details.getByRole('alert').getByText(/파일이 변경/).waitFor();
      assert.deepEqual(fs.readFileSync(file), changed);

      fs.writeFileSync(file, original);
      await remove.click();
      await approval.getByRole('button', { name: '영구 삭제', exact: true }).click();
      await history.getByText('정리할 만료 파일이 없습니다.').waitFor();
      await dialog.getByRole('button', { name: '최근 실행', exact: true }).click();
      await details.locator('summary').click();
      await details.getByText(/파일 삭제 완료/).waitFor();
      assert.equal(fs.existsSync(file), false);
      assert.equal(fs.readdirSync(output).length, 2);
      const saved = (await state(profileId)).runs.find(run => run.id === artifactRun.id);
      assert.ok(saved.artifact.verified_at > 0 && saved.artifact.removed_at > 0);
      console.log('Verified stored SHA-256, blocked unexpired and changed files, and removed only the reviewed expired backup.');
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}

function seedLargeSnapshot(db, blocks = 256) {
  db.exec(`CREATE TABLE large_snapshot (data BLOB);
    WITH RECURSIVE blocks(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM blocks WHERE n<${blocks})
    INSERT INTO large_snapshot SELECT zeroblob(1048576) FROM blocks;`);
}

async function verifyPlanValidation(dialog, state) {
  const button = dialog.getByRole('button', { name: '계획 검증', exact: true });
  const result = dialog.getByRole('region', { name: '백업 계획 검증 결과', exact: true });
  const folder = dialog.getByLabel('저장 폴더');
  await folder.fill(path.join(root, '없는 백업 경로'));
  await button.click();
  await result.getByText(/백업 폴더를 열 수 없습니다/).waitFor();
  await result.getByText('SQLite 원본을 읽을 수 있습니다.', { exact: true }).waitFor();
  await folder.fill(output);
  await result.waitFor({ state: 'detached' });
  await button.click();
  await result.getByText('저장 폴더에서 임시 파일을 만들고 지웠습니다.', { exact: true }).waitFor();
  await result.getByText(/원본 크기 .* 사용 가능/).waitFor();
  await result.getByText(/^다음 실행 /).waitFor();
  assert.equal(await result.getByText('실패', { exact: true }).count(), 0);
  const draftState = await state();
  assert.equal(draftState.plan, null);
  assert.deepEqual(draftState.runs, []);
  assert.deepEqual(fs.readdirSync(output), []);

  await dialog.getByLabel('실행 주기').selectOption('calendar');
  await dialog.getByLabel('Cron 식', { exact: true }).fill('60 12 * * *');
  await button.click();
  await result.getByText(/cron 식의 분, 시, 일, 월, 요일/).waitFor();
  assert.equal(await result.getByRole('listitem').count(), 1);
  assert.equal((await state()).plan, null);
  assert.deepEqual(fs.readdirSync(output), []);
  console.log('Validated the unsaved SQLite plan and reported missing storage and invalid cron without creating a backup.');
}

async function verifyFileNames(page, dialog, history, state, profileId) {
  const field = dialog.getByLabel('파일 이름 규칙');
  const preview = dialog.getByRole('button', { name: '이름 미리보기', exact: true });
  const example = dialog.getByLabel('백업 파일 이름 미리보기', { exact: true });
  assert.equal(await field.inputValue(), '{prefix}-{utc}');
  await field.fill('../{prefix}');
  await preview.click();
  await dialog.getByRole('alert').getByText(/파일 이름 규칙에는/).waitFor();
  const template = '보관_{engine}_{date}_{trigger}-{prefix}';
  await field.fill(template);
  await preview.click();
  await example.waitFor();
  assert.match(await example.innerText(), /^보관_sqlite_\d{4}-\d{2}-\d{2}_scheduled-fixture-0{8}-0{4}-0{4}-0{4}-0{12}\.sqlite$/);
  await dialog.getByLabel('실행 주기').selectOption('once');
  await dialog.getByLabel('첫 실행 (이 장치 시각)').fill(dateInput(Math.floor(Date.now() / 1000) + 9));
  await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
  await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '지금 백업', exact: true }).click();
  await history.getByText(/무결성 검사 통과 · 수동 실행/).waitFor();
  await history.getByText(/무결성 검사 통과 · 예약 실행/).waitFor({ timeout: 18000 });
  const saved = await state(profileId);
  assert.equal(saved.plan.file_name_template, template);
  assert.equal(saved.runs.length, 2);
  for (const run of saved.runs) {
    const day = new Date(run.started_at * 1000).toISOString().slice(0, 10);
    assert.equal(path.basename(run.path), `보관_sqlite_${day}_${run.trigger_kind}-fixture-${run.id}.sqlite`);
    assert.equal(run.artifact.sha256, createHash('sha256').update(fs.readFileSync(run.path)).digest('hex'));
    verifySnapshot(run.path);
  }
  const scheduled = saved.runs.find(run => run.trigger_kind === 'scheduled');
  const manual = saved.runs.find(run => run.trigger_kind === 'manual');
  const metadata = new DatabaseSync(path.join(root, 'workspace', 'workspace.sqlite'));
  try { metadata.prepare('UPDATE backup_runs SET expires_at=0 WHERE id=?').run(scheduled.id); }
  finally { metadata.close(); }
  await dialog.getByRole('button', { name: '만료 파일', exact: true }).click();
  const details = history.locator('details').filter({ hasText: '예약 실행' });
  await details.locator('summary').click();
  await details.getByRole('button', { name: '파일 지문 확인', exact: true }).click();
  await details.getByRole('status').getByText(/생성 당시 기록과 일치/).waitFor();
  await details.getByRole('button', { name: '만료 파일 삭제', exact: true }).click();
  const approval = page.getByRole('dialog', { name: '만료 백업 영구 삭제', exact: true });
  await approval.getByRole('button', { name: '영구 삭제', exact: true }).click();
  await approval.waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(scheduled.path), false);
  assert.equal(fs.existsSync(manual.path), true);
  console.log('Stored and rendered the custom SQLite name for manual and scheduled runs, then verified and removed only the reviewed expired file.');
}

async function verifyWorkspaceHistory(page, dialog, command, profile) {
  const secondProject = await command('create_project', { name: '두 번째 백업 프로젝트' });
  const second = await command('create_sqlite_profile', {
    projectId: secondProject.id, name: '재실행할 원본', path: source, environment: 'DEV',
  });
  const secondOutput = path.join(root, '두 번째 백업');
  const temporarilyMoved = secondOutput + '-moved';
  fs.mkdirSync(secondOutput);
  const save = (profileId, directory) => command('save_sqlite_backup_plan', { profileId, input: {
    revision: null, directory, prefix: 'history', interval_minutes: null, retention_days: 7, retry_limit: 0, next_at: null,
  } });
  const run = profileId => command('run_sqlite_backup_plan', { profileId, revision: 1 });
  await save(profile.id, output);
  await save(second.id, secondOutput);
  const success = await run(profile.id);
  assert.equal(success.status, 'succeeded');
  fs.renameSync(secondOutput, temporarilyMoved);
  try { assert.equal((await run(second.id)).status, 'failed'); }
  finally { fs.renameSync(temporarilyMoved, secondOutput); }
  const db = new DatabaseSync(path.join(root, 'workspace', 'workspace.sqlite'));
  try {
    const insert = db.prepare("INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path, message) " +
      "SELECT ?, profile_id, workspace_path, 'scheduled', 'skipped', ?, '', ? FROM backup_runs WHERE id=?");
    for (let index = 0; index < 42; index++) {
      insert.run('history-fixture-' + index, success.started_at - 1, '페이지 경계 검증 ' + index, success.id);
    }
  } finally { db.close(); }

  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByRole('button', { name: '작업 기록', exact: true }).click();
  await page.getByRole('button', { name: '백업 실행', exact: true }).click();
  const view = page.getByRole('region', { name: '백업 실행 기록', exact: true });
  const entries = view.getByRole('listitem');
  await view.getByText('재실행할 원본', { exact: true }).waitFor();
  assert.equal(await entries.count(), 40);
  await view.getByRole('button', { name: '이전 기록 더 보기', exact: true }).click();
  await view.getByText('페이지 경계 검증 0', { exact: true }).waitFor();
  assert.equal(await entries.count(), 4);
  await view.getByRole('button', { name: '이전 페이지', exact: true }).click();
  await view.getByText(profile.name, { exact: true }).first().waitFor();

  await view.getByLabel('프로젝트').selectOption(secondProject.id);
  await view.getByLabel('실행 상태').selectOption('failed');
  await view.getByLabel('실행 방식').selectOption('manual');
  const failed = entries.filter({ hasText: '재실행할 원본' });
  await failed.getByText('실패', { exact: true }).waitFor();
  assert.equal(await entries.count(), 1);
  await failed.getByRole('button', { name: '백업 계획 열기', exact: true }).click();
  await dialog.getByText('재실행할 원본', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '지금 백업', exact: true }).click();
  await dialog.getByText('백업을 만들고 무결성을 확인했습니다.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  assert.equal(await view.getByLabel('프로젝트').inputValue(), secondProject.id);
  assert.equal(await view.getByLabel('실행 상태').inputValue(), 'failed');
  assert.equal(await view.getByLabel('실행 방식').inputValue(), 'manual');
  await view.getByLabel('실행 상태').selectOption('succeeded');
  await entries.getByText('무결성 검사 통과', { exact: true }).waitFor();
  assert.equal(await entries.count(), 1);
  await entries.getByText('상세', { exact: true }).click();
  await entries.getByText('파일 경로', { exact: true }).waitFor();
  assert.equal(fs.readdirSync(secondOutput).length, 1);
  console.log('Windows backup history combined two projects, paged tied records, filtered failures, and reran the saved plan.');
}

async function verifyConcurrency(dialog, history, command, projectId, waitingProfile) {
  const addProfile = async name => {
    const file = path.join(root, name + '.sqlite');
    const source = new DatabaseSync(file);
    try { seedLargeSnapshot(source, 512); } finally { source.close(); }
    const profile = await command('create_sqlite_profile', { projectId, name, path: file, environment: 'DEV' });
    return profile.id;
  };
  const first = await addProfile('parallel-first');
  const second = await addProfile('parallel-second');
  const profiles = [first, second, waitingProfile];
  const setPlan = (profileId, revision, next_at) => command('save_sqlite_backup_plan', { profileId, input: {
    revision, directory: output, prefix: 'parallel', interval_minutes: null, retention_days: 7, retry_limit: 0, next_at,
  } });
  for (const profileId of profiles) await setPlan(profileId, null, null);
  const state = (instance, profileId) => instance('sqlite_backup_plan', { profileId });
  const run = (instance, profileId) => instance('run_sqlite_backup_plan', { profileId, revision: 1 });
  const cancel = (instance, profileId, runId) => instance('cancel_backup_plan_run', { profileId, runId });
  const waitForRun = async (instance, profileId) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const active = (await state(instance, profileId)).runs.find(job => job.can_cancel);
      if (active) return active;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail('The backup did not start in the expected app instance.');
  };
  const limit = dialog.getByLabel('작업 공간 동시 백업 한도');
  assert.equal(await limit.inputValue(), '1');
  await limit.selectOption('2');
  await dialog.getByText('작업 공간의 동시 백업 실행 한도를 저장했습니다.', { exact: true }).waitFor();

  await withSecondDesktopInstance(root, async other => {
    const policy = (await state(other, first)).execution_policy;
    assert.equal(policy.max_concurrent, 2);
    const firstResult = run(command, first);
    const secondResult = run(other, second);
    const results = Promise.all([firstResult, secondResult]);
    void results.catch(() => {});
    const [firstRun, secondRun] = await Promise.all([waitForRun(command, first), waitForRun(other, second)]);
    assert.equal((await state(other, first)).runs[0].can_cancel, false);
    assert.equal((await state(command, second)).runs[0].can_cancel, false);
    await assert.rejects(run(other, first), /이미 실행 중/);
    await assert.rejects(run(command, waitingProfile), /실행 한도/);

    await other('set_backup_concurrency', { revision: policy.revision, maxConcurrent: 1 });
    assert.equal(await cancel(command, first, firstRun.id), true);
    assert.equal((await firstResult).status, 'cancelled');
    await assert.rejects(run(other, waitingProfile), /실행 한도/);
    assert.equal(await cancel(other, second, secondRun.id), true);
    assert.deepEqual((await results).map(job => job.status), ['cancelled', 'cancelled']);
    assert.equal((await run(other, waitingProfile)).status, 'succeeded');
  });

  await limit.locator('option:checked').filter({ hasText: '1개' }).waitFor({ state: 'attached' });
  await limit.selectOption('2');
  await dialog.getByText('작업 공간의 동시 백업 실행 한도를 저장했습니다.', { exact: true }).waitFor();
  const due = Math.floor(Date.now() / 1000) + 8;
  await setPlan(first, 1, due);
  await setPlan(second, 1, due);
  await setPlan(waitingProfile, 1, due + 1);
  await dialog.getByText('예약 백업 실행 대기 중', { exact: true }).waitFor({ timeout: 17000 });
  const [firstRun, secondRun] = await Promise.all([waitForRun(command, first), waitForRun(command, second)]);
  assert.equal(firstRun.trigger_kind, 'scheduled');
  assert.equal(secondRun.trigger_kind, 'scheduled');
  const waiting = await state(command, waitingProfile);
  assert.equal(waiting.plan.next_at, due + 1);
  assert.equal(waiting.runs.length, 1);
  assert.equal(await cancel(command, first, firstRun.id), true);
  assert.equal(await cancel(command, second, secondRun.id), true);
  await history.getByText(/무결성 검사 통과 · 예약 실행/).waitFor();
  assert.equal((await state(command, waitingProfile)).plan.next_at, null);
  console.log('Two Windows instances shared the limit and duplicate protection, then one scheduler ran two plans while a third waited.');
}

async function scheduleLargeBackup(db, dialog, timeoutSeconds) {
  seedLargeSnapshot(db);
  await dialog.getByLabel('실행 주기').selectOption('periodic');
  await dialog.getByLabel('간격 (분)', { exact: true }).fill('20');
  const timeout = dialog.getByLabel('최대 실행 시간 (초)', { exact: true });
  assert.equal(await timeout.inputValue(), '0');
  if (timeoutSeconds) await timeout.fill(String(timeoutSeconds));
  const due = Math.floor(Date.now() / 1000) + 8;
  await dialog.getByLabel('첫 실행 (이 장치 시각)').fill(dateInput(due));
  await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
  await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
  return due;
}

async function verifyCancellation(db, dialog, history, instance, state, due) {
  const cancel = dialog.getByRole('button', { name: '백업 취소', exact: true });
  await cancel.waitFor({ timeout: 18000 });
  const active = (await state()).runs[0];
  assert.equal(active.status, 'running');
  assert.equal(active.can_cancel, true);
  assert.ok(fs.readdirSync(output).some(name => name.startsWith('.stackport-backup-')));
  const cli = process.env.STACKPORT_TEST_BACKUP_CLI_EXE;
  if (cli) {
    const directory = process.env.STACKPORT_DATA_DIR;
    assert.ok(directory && path.resolve(directory).startsWith(path.resolve(root) + path.sep));
    const output = execFileSync(cli, ['--data-dir', directory, 'backup', 'cancel', active.profile_id, active.id], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), { run_id: active.id, requested: true });
  } else {
    await cancel.click();
  }
  await history.getByText(/취소됨 · 예약 실행/).waitFor();
  await instance.getByText('SQLite 예약 백업 취소', { exact: true }).waitFor();
  const finished = await state();
  const [run] = finished.runs;
  assert.equal(run.id, active.id);
  assert.equal(run.status, 'cancelled');
  assert.equal(run.can_cancel, false);
  assert.equal(run.artifact, null);
  assert.equal(finished.plan.retry_at, null);
  assert.equal(finished.plan.next_at, due + 1200);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM large_snapshot').get().n, 256);
  console.log(`Cancelled an in-flight SQLite snapshot ${cli ? 'from the CLI' : 'from the desktop'}, cleaned staging, and kept the next scheduled run without a retry.`);
}

async function verifyTimeout(db, dialog, history, instance, state, due) {
  const timedOut = history.getByText(/시간 초과 · 예약 실행/);
  await timedOut.waitFor({ timeout: 18000 });
  await instance.getByText('SQLite 예약 백업 시간 초과', { exact: true }).waitFor();
  await timedOut.click();
  await history.getByText('백업 실행 제한 시간(1초)을 초과했습니다.', { exact: true }).waitFor();
  await history.getByText(/^실행 시간 \d+초$/).waitFor();
  const { plan, runs: [run] } = await state();
  assert.equal(plan.timeout_seconds, 1);
  assert.equal(plan.next_at, due + 1200);
  assert.equal(plan.retry_at, run.finished_at + 60);
  assert.equal(plan.retry_attempt, 1);
  assert.equal(run.status, 'timed_out');
  assert.equal(run.can_cancel, false);
  assert.equal(run.artifact, null);
  assert.equal(await dialog.getByRole('button', { name: '백업 취소', exact: true }).count(), 0);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM large_snapshot').get().n, 256);
  console.log('SQLite exceeded its saved one-second limit, cleaned staging, and queued a retry with the next schedule intact.');
}

async function verifyCalendarPlan(dialog, history, state, storeRun) {
  await dialog.getByLabel('실행 주기').selectOption('calendar');
  await dialog.getByLabel('Cron 식', { exact: true }).fill('0 9 * * MON');
  const zone = dialog.getByLabel('예약 시간대', { exact: true });
  const preview = dialog.getByRole('button', { name: '일정 미리보기', exact: true });
  const dates = dialog.getByRole('list', { name: '다음 실행 시각', exact: true });
  const excluded = dialog.getByLabel('제외 날짜 (선택)');
  await zone.fill('Invalid/Place');
  await preview.click();
  await dialog.getByRole('alert').getByText(/IANA 시간대/).waitFor();
  await zone.fill('Asia/Seoul');
  await preview.click();
  await dates.getByRole('listitem').first().waitFor();
  const entries = await dates.getByRole('listitem').allTextContents();
  assert.equal(entries.length, 5);
  assert.match(entries[0], /^\d{4}-\d{2}-\d{2} 09:00 \+09:00$/);
  await excluded.fill(entries[0].slice(0, 10));
  await preview.click();
  await dates.getByText(entries[1], { exact: true }).waitFor();
  assert.equal((await dates.getByRole('listitem').first().innerText()), entries[1]);
  await dialog.getByLabel('Cron 식', { exact: true }).fill('* * * * *');
  await excluded.fill('2099-12-25');
  await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
  await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
  const { plan } = await state();
  assert.deepEqual(plan.calendar, { expression: '* * * * *', time_zone: 'Asia/Seoul', excluded_dates: ['2099-12-25'] });
  assert.equal(plan.interval_minutes, null);
  console.log('Validated the calendar preview and waiting for the next real minute tick.');
  await history.getByText(/무결성 검사 통과 · 예약 실행/).first().waitFor({ timeout: 75000 });
  const onward = await state();
  const run = onward.runs.find(item => item.trigger_kind === 'scheduled');
  storeRun(run);
  assert.ok(run.started_at >= plan.next_at && onward.plan.next_at > run.started_at);
  assert.equal(onward.plan.next_at % 60, 0);
  await dialog.getByRole('button', { name: '예약 중지', exact: true }).click();
  await dialog.getByText('예약 실행을 중지했습니다.', { exact: true }).waitFor();
  const paused = (await state()).plan;
  assert.equal(paused.next_at, null);
  assert.deepEqual(paused.calendar, plan.calendar);
  assert.equal(await zone.inputValue(), 'Asia/Seoul');
  console.log('Ran a real calendar backup and kept the calendar rule when paused.');
}

async function verifySkippedCalendarPlan(dialog, history, instance, state, storeRun) {
  const excludedDate = new Date(Date.now() + 60_000).toISOString().slice(0, 10);
  await dialog.getByLabel('실행 주기').selectOption('calendar');
  await dialog.getByLabel('Cron 식', { exact: true }).fill('* * * * *');
  await dialog.getByLabel('예약 시간대', { exact: true }).fill('UTC');
  await dialog.getByLabel('제외 날짜 (선택)').fill(excludedDate);
  await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
  await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
  const { plan } = await state();
  assert.equal(new Date(plan.next_excluded_at * 1000).toISOString().slice(0, 10), excludedDate);
  const skipped = history.getByText(/건너뜀 · 예약 실행/);
  await skipped.waitFor({ timeout: 75000 });
  await instance.getByText('SQLite 예약 백업 건너뜀', { exact: true }).waitFor();
  await skipped.click();
  await history.getByText(`달력 제외일 ${excludedDate}의 예약을 건너뛰었습니다.`, { exact: true }).waitFor();
  await history.getByText(/^예정 시각 /).waitFor();
  const changed = await state();
  const [entry] = changed.runs;
  assert.equal(entry.status, 'skipped');
  assert.equal(entry.scheduled_at, plan.next_excluded_at);
  assert.equal(entry.path, '');
  assert.equal(entry.artifact, null);
  assert.equal(changed.plan.next_excluded_at, null);
  assert.equal(changed.plan.next_at, plan.next_at);
  assert.deepEqual(fs.readdirSync(output), []);
  await dialog.getByRole('button', { name: '지금 백업', exact: true }).click();
  await history.getByText(/무결성 검사 통과 · 수동 실행/).waitFor();
  const finished = await state();
  storeRun(finished.runs.find(run => run.trigger_kind === 'manual'));
  assert.equal(finished.runs.filter(run => run.status === 'skipped').length, 1);
  await dialog.getByLabel('파일 이름 접두어').fill('revised');
  await dialog.getByRole('button', { name: '계획 저장', exact: true }).click();
  await dialog.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
  assert.equal((await state()).plan.next_excluded_at, null);
  console.log('The real Windows scheduler recorded the excluded date once and kept the next eligible time. Manual backup worked.');
}

async function verifyRetryPlan(dialog, history, state, storeRun) {
  const scheduled = dialog.getByRole('checkbox', { name: '예약 실행', exact: true });
  const save = dialog.getByRole('button', { name: '계획 저장', exact: true });
  const savedNotice = dialog.getByText('백업 계획을 저장했습니다.', { exact: true });
  const gap = dialog.getByLabel('재시도 간격 (분)', { exact: true });
  await scheduled.uncheck();
  await dialog.getByLabel('최대 재시도 횟수', { exact: true }).fill('2');
  await gap.fill('3');
  await save.click();
  await savedNotice.waitFor();
  const paused = (await state()).plan;
  assert.equal(paused.retry_limit, 2);
  assert.equal(paused.retry_delay_minutes, 3);
  assert.equal(paused.next_at, null);

  await scheduled.check();
  await dialog.getByLabel('실행 주기').selectOption('once');
  await gap.fill('1');
  await dialog.getByLabel('첫 실행 (이 장치 시각)').fill(dateInput(Math.floor(Date.now() / 1000) + 9));
  await save.click();
  await savedNotice.waitFor();
  fs.renameSync(output, displaced);
  try {
    await history.getByText(/실패 · 예약 실행/).waitFor();
    const initial = await state();
    assert.equal(initial.runs[0].retry_attempt, null);
    assert.equal(initial.plan.retry_attempt, 1);
    assert.equal(initial.plan.retry_at - initial.runs[0].finished_at, 60);
    console.log('The initial failure queued retry 1, using the saved retry interval.');
    await history.getByText(/실패 · 자동 재시도 \(1차\)/).waitFor({ timeout: 80000 });
    const firstRetry = await state();
    assert.equal(firstRetry.runs[0].retry_attempt, 1);
    assert.equal(firstRetry.plan.retry_attempt, 2);
    assert.equal(firstRetry.plan.retry_at - firstRetry.runs[0].finished_at, 60);
    assert.equal(fs.readdirSync(displaced).length, 0);
  } finally { fs.renameSync(displaced, output); }
  await history.getByText(/무결성 검사 통과 · 자동 재시도 \(2차\)/).waitFor({ timeout: 80000 });
  const finished = await state();
  assert.equal(finished.plan.retry_at, null);
  assert.equal(finished.plan.retry_attempt, null);
  assert.deepEqual(finished.runs.map(run => run.retry_attempt), [2, 1, null]);
  storeRun(finished.runs[0]);
  assert.equal(fs.readdirSync(output).length, 1);
  console.log('Retry 2 published the verified backup and cleared the pending retry.');
}

main().catch(error => { console.error(error); process.exit(1); });
