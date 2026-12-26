const assert = require('node:assert/strict');

// Retain source only for queries that the fixture subsequently reopens.
async function optInToSqlHistory(page, workspace = page) {
  await workspace.getByRole('button', { name: '최근 SQL', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '최근 SQL', exact: true });
  const keep = dialog.getByRole('checkbox', { name: '이 연결의 SQL 원문 보관', exact: true });
  const reveal = dialog.getByRole('button', { name: 'SQL 원문 표시', exact: true });
  await keep.waitFor();
  if (!await keep.isChecked()) {
    assert.equal(await reveal.count(), 0);
    await keep.check();
    assert.equal(await reveal.count(), 0, 'Enabling retention must not recover previous source');
  }
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
}

module.exports = { optInToSqlHistory };
