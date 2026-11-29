const assert = require('node:assert/strict');

async function verifyNetworkObjectFavorite(page, { workspace, object, qualified, disconnect, loginTitle, connect }) {
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  const scopes = explorer.getByRole('group', { name: '즐겨찾기 범위', exact: true });
  const project = scopes.getByRole('button', { name: '프로젝트', exact: true });
  const personal = scopes.getByRole('button', { name: '개인', exact: true });
  const pin = workspace.getByRole('button', { name: `${qualified} 프로젝트 즐겨찾기`, exact: true });
  const shortcut = explorer.getByRole('button', { name: `프로젝트 즐겨찾기 ${qualified} 열기`, exact: true });
  await project.click();
  await pin.click();
  await shortcut.waitFor();
  assert.equal(await pin.getAttribute('aria-pressed'), 'true');
  await personal.click();
  assert.equal(await shortcut.count(), 0);
  await project.click();
  await workspace.getByRole('button', { name: disconnect, exact: true }).click();

  await shortcut.click();
  const login = page.getByRole('dialog', { name: loginTitle, exact: true });
  await login.waitFor();
  assert.equal(await login.getByLabel('운영 환경 확인').inputValue(), '');
  await page.keyboard.press('Escape');
  await login.waitFor({ state: 'detached' });
  assert.equal(await workspace.getByRole('heading', { name: object, exact: true }).count(), 0);

  await connect(async () => {
    await page.keyboard.press('Control+Shift+P');
    const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
    await palette.getByRole('combobox', { name: '명령 검색', exact: true }).fill(`${qualified} 프로젝트 즐겨찾기`);
    await palette.getByRole('option').filter({ hasText: qualified }).waitFor();
    await palette.getByRole('combobox', { name: '명령 검색', exact: true }).press('Enter');
  });
  await workspace.getByRole('heading', { name: object, exact: true }).waitFor();
  await page.waitForFunction(name => document.activeElement?.textContent === name, object);
  await pin.waitFor();
  assert.equal(await pin.getAttribute('aria-pressed'), 'true');
  await workspace.getByRole('button', { name: disconnect, exact: true }).click();
  await explorer.getByRole('button', { name: `${qualified} 프로젝트 즐겨찾기 해제`, exact: true }).click();
  await shortcut.waitFor({ state: 'detached' });
}

module.exports = { verifyNetworkObjectFavorite };
