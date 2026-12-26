// Shared by the disposable PostgreSQL, MySQL and MariaDB Windows fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');

async function verifyRecordForm(page, workspace, grid, { root, engine, size, values }) {
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const launch = button(workspace, '행 보기');
  const dialog = page.getByRole('dialog', { name: '행 보기', exact: true });
  const action = name => button(dialog, name);
  const last = size + 3;
  const fields = dialog.locator('.record-fields');
  async function row(number) {
    await dialog.locator('.record-position').filter({ hasText: new RegExp('^\\s*' + number + '행') }).waitFor();
    for (const value of values(number)) {
      await fields.getByText(value, { exact: true }).waitFor();
    }
  }
  async function close() {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    // Paging the independent form must never move the grid behind it.
    await grid.getByText(values(1)[0], { exact: true }).waitFor();
    assert.equal(await grid.locator('tbody tr').count(), size);
  }
  try {
    await launch.click();
    await row(1);
    assert.ok(await action('첫 행').isDisabled());
    assert.ok(await action('이전 행').isDisabled());
    await action('다음 행').click();
    await row(2);
    await action('마지막 행').click();
    await row(last);
    assert.ok(await action('다음 행').isDisabled());
    await action('북마크 추가').click();
    await action('북마크 해제').waitFor();
    await dialog.screenshot({ path: path.join(root, engine + '-record-last.png') });
    await action('이전 행').click();
    await row(last - 1);
    await action('첫 행').click();
    await row(1);
    const jump = dialog.getByLabel('이동할 행 번호', { exact: true });
    await jump.fill(String(size));
    await jump.press('Enter');
    await row(size);
    await action('다음 행').click();
    await row(size + 1);
    await action('이전 행').click();
    await row(size);
    await close();
    await launch.click();
    await row(1);
    const mark = action(last + '행 북마크로 이동');
    await mark.click();
    await row(last);
    await action('북마크 해제').click();
    await mark.waitFor({ state: 'hidden' });
    await action('북마크 추가').waitFor();
    await close();
  } catch (error) {
    await page.screenshot({ path: path.join(root, engine + '-record-failure.png') });
    throw error;
  }
}

module.exports = { verifyRecordForm };
