const assert = require('node:assert/strict');

async function verifyDatabaseProfileTest(page, target, deniedReadTarget) {
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: '저장 전 DB 연결 테스트 검증' });
  const profiles = () => command(`list_${target.engine}_profiles`, { projectId: project.id });
  const input = { ...target, settings: { ...target.settings, name: '', environment: 'PROD' } };
  const probe = (value, confirmation = 'PROD') => command('test_database_connection', { target: value, confirmation });
  const recent = async () => (await command('diagnostic_journal')).entries;
  async function checkFailure(result, code) {
    const { recorded, ...receipt } = result.diagnostic;
    assert.equal(recorded, true);
    assert.equal(receipt.steps.at(-1).failure.code, code);
    assert.deepEqual((await recent())[0], receipt);
    const exported = await command('preview_diagnostic_report', { ids: [receipt.id] });
    assert.deepEqual(JSON.parse(exported.json).entries, [receipt]);
    assert.doesNotMatch(exported.json, /incorrect-profile-test-password|127\.0\.0\.1|localhost/);
    if (input.secret) assert.equal(exported.json.includes(input.secret), false);
  }
  const before = await recent();
  await assert.rejects(probe(input, ''), /PROD/);
  assert.deepEqual(await recent(), before);
  assert.deepEqual(await profiles(), []);

  const invalid = { ...input, secret: 'incorrect-profile-test-password' };
  const rejected = await probe(invalid);
  assert.equal(rejected.outcome.status, 'failed', JSON.stringify(rejected));
  assert.equal(rejected.outcome.phase, 'connection');
  await checkFailure(rejected, 'DB_CONNECTION_FAILED');
  assert.doesNotMatch(JSON.stringify(rejected), /incorrect-profile-test-password/);

  const accepted = await probe(input);
  assert.equal(accepted.outcome.status, 'passed', JSON.stringify(accepted));
  assert.equal(accepted.diagnostic.recorded, false);
  assert.equal((await recent())[0].id, rejected.diagnostic.id);
  if (target.engine !== 'mongo') assert.equal(accepted.network.tcp.status, 'connected');
  assert.equal(JSON.stringify(accepted).includes(input.secret), false);

  if (deniedReadTarget) {
    const denied = await probe({ ...input, settings: { ...input.settings, ...deniedReadTarget } });
    assert.equal(denied.outcome.status, 'failed', JSON.stringify(denied));
    assert.equal(denied.outcome.phase, 'read');
    await checkFailure(denied, 'DB_READ_FAILED');
  }
  assert.deepEqual(await profiles(), []);
}

module.exports = { verifyDatabaseProfileTest };
