const assert = require('node:assert/strict');
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

// Shared by the disposable real database fixtures and the isolated WebView test.
// Open the row through the UI, then inspect the actual query controls and result.
async function openFromValueSearch(page, workspace, engine, { schema, table, column, term, keys, capture }) {
  await button(workspace, '데이터 검색').click();
  const dialog = role(page, 'dialog', '데이터 검색');
  const field = name => dialog.getByLabel(name, { exact: true });
  await field('찾을 값').waitFor();
  assert.ok(await field('찾을 값').evaluate(el => document.activeElement === el));
  assert.equal(await field('검색 범위').inputValue(), schema);
  await field('테이블 이름').fill(table);
  await field('열 이름').fill(column);
  await field('셀 전체 일치').check();
  await field('대소문자 구분').check();
  await field('찾을 값').fill(term);
  await field('찾을 값').press('Enter');
  const row = role(dialog, 'table', '일치하는 셀').locator('tbody tr')
    .filter({ has: page.locator('td:first-child').getByText(table, { exact: true }) })
    .filter({ has: page.getByRole('cell', { name: column, exact: true }) }).first();
  await row.waitFor();
  const cells = row.locator('td');
  assert.equal(await cells.first().locator('small').innerText(), schema);
  assert.equal(await cells.nth(2).textContent(), term);
  if (capture) await capture(dialog);
  if (keys) {
    assert.deepEqual(await cells.nth(3).locator('div').allTextContents(), keys.map(([name, value]) => name + ' = ' + value));
  }
  await button(row, keys ? '행 열기' : '테이블 열기').click();
  await dialog.waitFor({ state: 'detached' });
  const detail = role(workspace, 'region', engine + ' 객체 상세');
  const heading = role(detail, 'heading', table);
  await heading.waitFor();
  assert.ok(await heading.evaluate(el => document.activeElement === el));
  const grid = role(detail, 'table', engine + ' 데이터 미리보기');
  await grid.locator('tbody tr').first().waitFor();
  if (keys) {
    assert.equal(await grid.locator('tbody tr').count(), 1);
    await grid.getByText(term, { exact: true }).waitFor();
    const filters = detail.locator('.table-query-controls');
    await filters.locator('summary').click();
    for (const [index, [name, value]] of keys.entries()) {
      const label = '필터 ' + (index + 1);
      assert.equal(await filters.getByLabel(label + ' 열', { exact: true }).inputValue(), name);
      assert.equal(await filters.getByLabel(label + ' 값', { exact: true }).inputValue(), value);
    }
    await filters.locator('summary').click();
  }
  return detail;
}

module.exports = { openFromValueSearch };
