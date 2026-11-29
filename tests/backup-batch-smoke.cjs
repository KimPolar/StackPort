/* Run against an isolated Windows StackPort instance with WebView2 CDP enabled. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
    const define = async (name, environment) => {
      const project = await command('create_project', { name: `${name} 프로젝트` });
      const file = path.join(root, `${name}.sqlite`);
      const db = new DatabaseSync(file);
      sources.push(db);
      db.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('배치 검증');");
      const profile = await command('create_sqlite_profile', { projectId: project.id, name, path: file, environment });
      const folder = fs.mkdtempSync(path.join(root, 'snapshot-'));
      await command('save_sqlite_backup_plan', {
        profileId: profile.id,
        input: { directory: folder, prefix: 'batch-gui', retention_days: 7, timeout_seconds: 60 },
      });
      return { db, folder };
    };
    const first = await define('운영 백업', 'PROD');
    const second = await define('개발 백업', 'DEV');
    await page.getByRole('button', { name: '작업 기록', exact: true }).click();
    await page.getByRole('button', { name: '백업 실행', exact: true }).click();
    await page.getByRole('button', { name: '백업 배치', exact: true }).click();
    const view = page.getByRole('region', { name: '백업 배치', exact: true });
    await view.getByRole('button', { name: '작업 공간 일반 변수', exact: true }).click();
    const workspaceVariables = page.getByRole('dialog', { name: '작업 공간 일반 변수', exact: true });
    await workspaceVariables.getByLabel('변수 목록').fill('RUN_LABEL=workspace-default');
    await workspaceVariables.getByRole('button', { name: '저장', exact: true }).click();
    await workspaceVariables.getByText('작업 공간 변수를 저장했습니다.', { exact: true }).waitFor();
    await workspaceVariables.getByRole('button', { name: '닫기', exact: true }).click();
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
    const openTemplate = async label => {
      await view.getByRole('button', { name: '배치 템플릿', exact: true }).click();
      await library.waitFor();
      const picker = library.getByRole('combobox', { name: '템플릿', exact: true });
      try { await picker.selectOption({ label }, { timeout: 10000 }); }
      catch (error) { throw new Error(await library.ariaSnapshot(), { cause: error }); }
      await library.getByRole('button', { name: '배치에 불러오기', exact: true }).waitFor();
    };
    await openTemplate('두 계획 확인 · v1 · 2개');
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
    await openTemplate('대기 항목 중단 확인 · v2 · 2개');
    await library.getByLabel('버전 이력').selectOption('1');
    await library.getByRole('button', { name: '이 버전 복제', exact: true }).click();
    await library.getByText('템플릿 사본을 저장했습니다.', { exact: true }).waitFor();
    assert.match(await library.getByRole('combobox', { name: '템플릿', exact: true }).locator('option:checked').textContent(), /두 계획 확인 사본/);
    await library.getByRole('button', { name: '닫기', exact: true }).click();
    await form.getByLabel('운영 환경 확인').fill('PROD');
    const submit = form.getByRole('button', { name: '배치 실행', exact: true });
    first.db.exec('BEGIN EXCLUSIVE;');
    try {
      await submit.click();
      await result.getByText('대기 항목 중단 확인', { exact: true }).waitFor();
      await result.getByRole('listitem').nth(0).getByText('실행 중', { exact: true }).waitFor();
      await result.getByRole('button', { name: '배치 중단', exact: true }).click();
      await result.getByRole('button', { name: '중단 처리 중…', exact: true })
        .or(result.getByText('중단됨', { exact: true })).waitFor();
    } finally { first.db.exec('ROLLBACK;'); }
    await result.getByText('중단됨', { exact: true }).waitFor();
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
    assert.deepEqual(errors, []);
    console.log('Desktop configured workspace variables, overrode them in a batch, displayed the applied values, and preserved the template.');
  } finally {
    for (const source of sources) source.close();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
