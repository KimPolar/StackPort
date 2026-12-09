/* Use an isolated desktop data folder and WebView2 CDP endpoint. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { requestClose, withSecondDesktopInstance } = require('./desktop-instance.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep));
const editor = page => page.getByRole('region', { name: '모델 문서 편집', exact: true });
const inspector = page => editor(page).getByRole('region', { name: '엔터티 속성', exact: true });
const entityName = page => inspector(page).getByLabel('엔터티 이름', { exact: true });
const confirm = page => page.getByRole('dialog', { name: '모델 변경 내용', exact: true });
const library = page => page.getByRole('complementary', { name: '프로젝트 모델 목록', exact: true });

async function enterModels(page) {
  await page.getByRole('button', { name: '모델', exact: true }).click();
  await page.getByRole('region', { name: '데이터 모델', exact: true }).waitFor();
}

async function addEntity(page, name, column, primary) {
  await editor(page).getByRole('button', { name: '엔터티 추가', exact: true }).click();
  await entityName(page).fill(name);
  await inspector(page).getByRole('button', { name: '속성 추가', exact: true }).click();
  await inspector(page).getByLabel('속성 이름', { exact: true }).fill(column);
  await inspector(page).getByLabel('자료형', { exact: true }).fill('INTEGER');
  if (primary) await inspector(page).getByLabel('기본 키', { exact: true }).check();
}

async function waitDraft(invoke, projectId, id, name) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const model = await invoke('open_schema_model', { projectId, id });
    if (model.draft?.document.entities[1]?.name === name) return model;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The model draft was not saved.');
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const primary = browser.contexts()[0].pages()[0];
  const command = (name, args) => primary.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const errors = [];
  try {
    const { id: projectId } = await command('create_project', { name: '모델 검증 프로젝트' });
    let id;
    await withSecondDesktopInstance(root, async (invoke, page) => {
      page.on('pageerror', error => errors.push(String(error)));
      await enterModels(page);
      await page.getByRole('button', { name: '새 모델', exact: true }).click();
      const create = page.getByRole('dialog', { name: '새 모델', exact: true });
      await create.getByLabel('모델 이름', { exact: true }).fill('주문 모델');
      await create.getByRole('button', { name: '모델 만들기', exact: true }).click();
      await editor(page).waitFor();
      await addEntity(page, '고객', '고객 번호', true);
      await addEntity(page, '주문', '고객 참조', false);
      await editor(page).getByRole('button', { name: '관계 추가', exact: true }).click();
      await editor(page).getByRole('button', { name: '속성 연결', exact: true }).click();
      await editor(page).getByRole('region', { name: '관계도 캔버스', exact: true }).getByRole('button', { name: '고객', exact: true }).waitFor();
      await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
      await editor(page).getByRole('status').getByText(/버전 2/).waitFor();
      if (process.env.STACKPORT_TEST_SCREENSHOT) {
        await page.getByRole('region', { name: '데이터 모델', exact: true }).screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
      }
      const [entry] = await invoke('list_schema_models', { projectId });
      id = entry.id;
      await entityName(page).fill('보관할 주문');
      const checkpoint = await waitDraft(invoke, projectId, id, '보관할 주문');
      assert.equal(checkpoint.document.entities[1].name, '주문');
      assert.equal(checkpoint.document.relationships[0].fields.length, 1);
    });

    await withSecondDesktopInstance(root, async (invoke, page, pid) => {
      page.on('pageerror', error => errors.push(String(error)));
      await enterModels(page);
      await library(page).getByRole('button', { name: /주문 모델.*초안/ }).click();
      await editor(page).getByRole('status').getByText('보관된 모델 초안을 열었습니다.', { exact: true }).waitFor();
      await editor(page).getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: '보관할 주문' });
      await entityName(page).fill('최신 주문');
      await page.getByRole('button', { name: '데이터베이스', exact: true }).click();
      requestClose(pid);
      await Promise.all([page.waitForEvent('close'), confirm(page).getByRole('button', { name: '초안 보관', exact: true }).click()]);
    });

    await withSecondDesktopInstance(root, async (invoke, page) => {
      page.on('pageerror', error => errors.push(String(error)));
      await waitDraft(invoke, projectId, id, '최신 주문');
      await enterModels(page);
      const open = library(page).getByRole('button', { name: /주문 모델/ });
      await open.click();
      await editor(page).getByRole('button', { name: '모델 닫기', exact: true }).click();
      await confirm(page).getByRole('button', { name: '변경 버리기', exact: true }).click();
      await editor(page).waitFor({ state: 'detached' });
      assert.equal((await invoke('open_schema_model', { projectId, id })).draft, null);
      await open.click();
      await editor(page).getByLabel('버전 이력', { exact: true }).selectOption('1');
      await editor(page).getByRole('button', { name: '선택 버전 편집', exact: true }).click();
      await editor(page).getByText('엔터티를 추가해 관계도를 시작하세요.', { exact: true }).waitFor();
      await editor(page).getByRole('button', { name: '새 버전 저장', exact: true }).click();
      await editor(page).getByRole('status').getByText(/버전 3/).waitFor();
      const previous = await invoke('read_schema_model_version', { projectId, id, revision: 2 });
      assert.equal(previous.entities[1].name, '주문');
      assert.equal(previous.relationships[0].fields.length, 1);
    });
    assert.deepEqual(errors, []);
    console.log('Windows schema models passed (entity and FK editing, immutable versions, crash draft, hidden-pane exit and discard).');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
