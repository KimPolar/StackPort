const assert = require('node:assert/strict');

async function verifyDatabaseProfileTest(page, target, deniedReadTarget) {
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: '저장 전 DB 연결 테스트 검증' });
  const profiles = () => command(`list_${target.engine}_profiles`, { projectId: project.id });
  const input = { ...target, settings: { ...target.settings, name: '', environment: 'PROD' } };
  const probe = (value, confirmation = 'PROD') => command('test_database_connection', { target: value, confirmation });
  await assert.rejects(probe(input, ''), /PROD/);
  assert.deepEqual(await profiles(), []);

  const invalid = { ...input, secret: 'incorrect-profile-test-password' };
  const rejected = await probe(invalid);
  assert.equal(rejected.outcome.status, 'failed', JSON.stringify(rejected));
  assert.equal(rejected.outcome.phase, 'connection');
  assert.doesNotMatch(JSON.stringify(rejected), /incorrect-profile-test-password/);

  const accepted = await probe(input);
  assert.equal(accepted.outcome.status, 'passed', JSON.stringify(accepted));
  if (target.engine !== 'mongo') assert.equal(accepted.network.tcp.status, 'connected');
  assert.equal(JSON.stringify(accepted).includes(input.secret), false);

  if (deniedReadTarget) {
    const denied = await probe({ ...input, settings: { ...input.settings, ...deniedReadTarget } });
    assert.equal(denied.outcome.status, 'failed', JSON.stringify(denied));
    assert.equal(denied.outcome.phase, 'read');
  }
  assert.deepEqual(await profiles(), []);
}

module.exports = { verifyDatabaseProfileTest };
