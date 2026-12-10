const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { withSecondDesktopInstance } = require('./desktop-instance.cjs');

async function verifyNetworkDictionarySchedule(page, { root, engine, label, input, password, schema, object, metadata, tunnel }) {
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: `${label} 데이터 사전 예약 검증` });
  let profile = await command(`create_${engine}_profile`, { projectId: project.id, input });
  const authScope = () => engine === 'postgres' ? { profile } : { profileId: profile.id, revision: profile.revision };
  const open = ({ rememberPassword = false, tunnelId = null } = {}) => command(`open_${engine}`, {
    ...authScope(), password, rememberPassword, tunnelId, confirmation: 'PROD',
  });
  const close = session => command(`close_${engine}`, { id: session.id });
  const forget = () => command(`forget_${engine}_password`, authScope());
  const directory = fs.mkdtempSync(path.join(root, 'scheduled-dictionary-'));
  const source = async session => {
    if (engine === 'mysql') return { engine, session_id: session.id, database: schema };
    const { schemas } = await command('postgres_schemas', { id: session.id, page: 0 });
    const match = schemas.find(item => item.name === schema && item.accessible);
    assert.ok(match, `Expected database scope ${schema}`);
    return { engine, session_id: session.id, schema: match.id };
  };
  const settings = (folder, seconds) => ({ name: '검증 일정', object, directory: folder, format: 'csv',
    cadence: { kind: 'once', start_at: Math.floor(Date.now() / 1000) + seconds } });
  const save = async (session, folder, seconds = 8) => command('save_dictionary_plan', { source: await source(session), previous: null, settings: settings(folder, seconds) });
  const plans = () => command('dictionary_plans', { engine, profileId: profile.id });
  const verifyOutput = (run, folder) => {
    assert.equal(run.status, 'succeeded', run.message);
    assert.equal(run.objects, 1);
    assert.ok(fs.readdirSync(folder).includes(path.basename(run.path)));
    const csv = fs.readFileSync(run.path, 'utf8');
    assert.ok(csv.includes(object));
    assert.match(csv, metadata);
    assert.ok(!csv.includes(password));
  };

  try {
    const temporary = await open();
    try { await assert.rejects(save(temporary, directory), /Windows 저장 암호/); }
    finally { await close(temporary); }
    assert.deepEqual(await plans(), []);

    const session = await open({ rememberPassword: true });
    let plan;
    try {
      assert.equal(session.credential_warning, null);
      plan = await save(session, directory);
      assert.equal(plan.scope_name, schema);
      assert.equal(plan.requires_review, false);
    } finally { await close(session); }

    const deadline = Date.now() + 45_000;
    let scheduled;
    while (Date.now() < deadline && !scheduled) {
      const runs = await command('dictionary_runs', { id: plan.id });
      scheduled = runs.find(run => run.scheduled_at !== null && run.status !== 'running');
      if (!scheduled) await delay(250);
    }
    assert.ok(scheduled, 'No scheduled run completed before the deadline');
    assert.equal(scheduled.scheduled_at, plan.next_at);
    verifyOutput(scheduled, directory);
    await withSecondDesktopInstance(root, async invoke => {
      const second = await invoke('run_dictionary_plan', { id: plan.id, revision: plan.revision });
      assert.equal(second.scheduled_at, null);
      assert.equal(second.status, 'succeeded', second.message);
      const csv = fs.readFileSync(second.path, 'utf8');
      assert.match(csv, metadata);
      assert.ok(!csv.includes(password));
    });
    assert.equal(fs.readdirSync(directory).length, 2);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    const connectorLabel = engine === 'postgres' ? 'PostgreSQL' : 'MySQL';
    await page.getByRole('button', { name: `${connectorLabel} ${input.name} 열기`, exact: true }).click();
    await page.getByRole('button', { name: `${connectorLabel} 연결`, exact: true }).click();
    const login = page.getByRole('dialog', { name: engine === 'postgres' ? 'PostgreSQL 연결' : 'MySQL 계열 연결', exact: true });
    await login.getByRole('checkbox', { name: '저장한 암호 사용', exact: true }).check();
    await login.getByLabel('운영 환경 확인').fill('PROD');
    await login.getByRole('button', { name: '연결', exact: true }).click();
    await login.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: schema, exact: true }).click();
    await page.getByRole('button', { name: '데이터 사전', exact: true }).click();
    const dictionary = page.getByRole('dialog', { name: `${label} 데이터 사전`, exact: true });
    await dictionary.getByRole('button', { name: '예약 설정', exact: true }).click();
    const schedule = page.getByRole('dialog', { name: `${label} 데이터 사전 예약`, exact: true });
    await schedule.getByRole('combobox', { name: '저장된 예약', exact: true }).selectOption(plan.id);
    await schedule.getByText(/저장 완료 · 예약 실행/).waitFor();
    await schedule.getByRole('button', { name: '닫기', exact: true }).click();
    await dictionary.getByRole('button', { name: '닫기', exact: true }).click();
    await page.getByRole('button', { name: `${connectorLabel} 연결 끊기`, exact: true }).click();

    if (tunnel) {
      const route = await tunnel(command, project);
      try {
        const routedDirectory = fs.mkdtempSync(path.join(root, 'tunneled-dictionary-'));
        const routed = await open({ tunnelId: route.id });
        let approved;
        try { approved = await save(routed, routedDirectory, 120); }
        finally { await close(routed); }
        await route.stop();
        const failed = await command('run_dictionary_plan', { id: approved.id, revision: approved.revision });
        assert.equal(failed.status, 'failed');
        assert.match(failed.message, /SSH 터널/);
        assert.deepEqual(fs.readdirSync(routedDirectory), []);
        await route.start();
        const before = route.forwarded();
        const successful = await command('run_dictionary_plan', { id: approved.id, revision: approved.revision });
        verifyOutput(successful, routedDirectory);
        assert.ok(route.forwarded() > before, 'Scheduled dictionary used the approved tunnel');
        await command('pause_dictionary_plan', { id: approved.id, revision: approved.revision });
      } finally { await route.close(); }
    }

    await forget();
    const missing = await command('run_dictionary_plan', { id: plan.id, revision: plan.revision });
    assert.equal(missing.status, 'failed');
    assert.match(missing.message, /저장된 .* 암호가 없습니다/);
    assert.equal(fs.readdirSync(directory).length, 2);
    profile = await command(`update_${engine}_profile`, { id: profile.id, revision: profile.revision, input: { ...input, name: input.name + ' 변경' } });
    assert.equal((await plans()).find(item => item.id === plan.id).requires_review, true);
    await assert.rejects(command('run_dictionary_plan', { id: plan.id, revision: plan.revision }), /다시 확인/);
  } finally {
    await forget();
  }
}

module.exports = { verifyNetworkDictionarySchedule };
