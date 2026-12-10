const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function verifyDictionary(page, workspace, engine, { columns, metadata, absent, allObjects }) {
  await workspace.getByRole('button', { name: '데이터 사전', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: engine + ' 데이터 사전', exact: true });
  const scope = dialog.getByLabel('문서 범위', { exact: true });
  assert.equal(await scope.inputValue(), 'selected');
  const document = dialog.frameLocator('iframe[title="데이터 사전 문서"]');
  const heading = document.getByRole('heading', { level: 2 });
  await heading.first().waitFor({ timeout: 65_000 });
  assert.equal(await heading.count(), 1);
  const text = await document.locator('body').innerText();
  for (const name of columns) assert.ok(text.includes(name), `Missing column ${name}`);
  if (metadata) assert.match(text, metadata);
  if (absent) assert.doesNotMatch(text, absent);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stackport-dictionary-'));
  const destination = path.join(directory, 'dictionary.csv');
  try {
    await dialog.getByLabel('파일 형식', { exact: true }).selectOption('csv');
    await dialog.getByLabel('새 파일 경로', { exact: true }).fill(destination);
    await dialog.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await dialog.getByText('데이터 사전을 저장했습니다.', { exact: true }).waitFor({ timeout: 65_000 });
    const csv = await fs.readFile(destination, 'utf8');
    assert.ok(csv.includes('기본 키 순서'));
    for (const name of columns) assert.ok(csv.includes(name), `Missing CSV column ${name}`);
    if (absent) assert.doesNotMatch(csv, absent);
  } finally {
    await fs.rm(destination, { force: true });
    await fs.rmdir(directory);
  }
  if (allObjects) {
    await scope.selectOption('all');
    await dialog.getByText(new RegExp(`객체 ${allObjects}개 · 열`)).waitFor({ timeout: 65_000 });
    await heading.nth(allObjects - 1).waitFor({ timeout: 65_000 });
    assert.equal(await heading.count(), allObjects);
    if (absent) assert.doesNotMatch(await document.locator('body').innerText(), absent);
  }
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
}

module.exports = { verifyDictionary };
