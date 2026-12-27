// SP-UI-002 / SP-UI-016. Exercise the real dialogs without opening any remote connections.
const assert = require('node:assert/strict');
const path = require('node:path');
const { runDatabaseWorkspace } = require('./database-workspace.cjs');
const named = name => ({ name, exact: true });

async function verify(page, invoke) {
  const { id: projectId } = await invoke('create_project', { name: '데이터 운영' });
  await page.reload();
  await page.locator('#project-select').selectOption(projectId);
  const dialog = title => page.getByRole('dialog', named(title));
  const picker = dialog('데이터베이스 연결 추가');
  const search = picker.getByRole('searchbox', named('데이터베이스 종류 검색'));
  const buttons = picker.getByRole('group', named('데이터베이스 종류')).getByRole('button');
  const engine = name => picker.getByRole('button', named(name));
  const mysql = dialog('MySQL 계열 연결 추가');
  const focus = locator => locator.and(page.locator(':focus')).waitFor();
  const capture = async (locator, name) => {
    await locator.screenshot({ path: path.join(process.env.STACKPORT_TEST_ROOT, name + '.png') });
    const geometry = await locator.evaluate(el => [el, ...el.querySelectorAll('form, fieldset, .dialog-actions')].map(node =>
      [node.tagName, node.clientWidth, node.scrollWidth, node.clientHeight, node.scrollHeight]));
    const [, width, contentWidth, height, contentHeight] = geometry[0];
    assert.ok(contentWidth <= width + 1 && contentHeight <= height + 1, name + ' ' + JSON.stringify(geometry));
  };
  const open = async () => {
    await page.locator('#workspace-explorer').getByRole('button', named('데이터베이스 연결 추가')).click();
    await focus(search);
    assert.equal(await search.inputValue(), '');
    assert.equal(await buttons.count(), 8);
  };

  await open();
  await capture(picker, 'database-picker');
  await search.press('ArrowDown');
  await focus(engine('SQLite'));
  await page.keyboard.press('ArrowRight');
  await focus(engine('PostgreSQL'));
  await page.keyboard.press('ArrowDown');
  await focus(engine('SQL Server'));
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowUp');
  await focus(search);
  await search.fill('알 수 없는 종류');
  await search.press('Enter');
  await picker.getByRole('status').getByText('일치하는 데이터베이스가 없습니다.').waitFor();
  assert.equal(await buttons.count(), 0);
  await search.press('Escape');
  await focus(search);
  assert.equal(await buttons.count(), 8);

  for (const [term, label] of [
    ['파일', 'SQLite'], ['ｐｇ 5432', 'PostgreSQL'], ['MSSQL', 'SQL Server'], ['오라클 1521', 'Oracle Database'],
    ['443', 'Snowflake'], ['몽고', 'MongoDB'], ['레디스', 'Redis'],
  ]) {
    await search.fill(term);
    assert.equal(await buttons.count(), 1, term);
    await engine(label).click();
    const form = dialog(label + ' 연결 추가');
    await focus(form.getByLabel(label === 'SQLite' ? '이름' : '연결 이름', { exact: true }));
    await capture(form, 'profile-' + label.toLowerCase().replaceAll(' ', '-'));
    if (label === 'Oracle Database') assert.equal(await form.getByLabel('포트', { exact: true }).inputValue(), '2484');
    await page.setViewportSize({ width: 410, height: 360 });
    await form.locator('fieldset :is(input, select):visible').last().focus();
    const positions = await form.evaluate(el => {
      const header = el.querySelector('.dialog-heading').getBoundingClientRect();
      const footer = el.querySelector('.dialog-actions').getBoundingClientRect();
      const active = document.activeElement.getBoundingClientRect();
      const scroll = el.querySelector('.database-profile-scroll');
      return header.top >= 0 && footer.bottom <= innerHeight && active.top >= header.bottom &&
        active.bottom <= footer.top && scroll.scrollWidth <= scroll.clientWidth + 1;
    });
    assert.ok(positions, label + ' fields must be visible between header and footer at 410×360');
    await page.keyboard.press('Escape');
    await form.waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1360, height: 920 });
    await open();
  }
  await search.fill('마리아 3306');
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await focus(search);
  await search.press('Enter');
  const name = mysql.getByLabel('연결 이름', { exact: true });
  await focus(name);
  await name.fill('주문 조회');
  await mysql.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await mysql.getByLabel('사용자 이름').fill('fixture');
  await mysql.getByLabel('시작 데이터베이스').fill('orders');
  assert.equal(await mysql.getByLabel('포트').inputValue(), '3306');
  const transport = mysql.getByLabel('전송 방식');
  assert.equal(await transport.inputValue(), 'tls');
  await capture(mysql, 'mysql-profile');
  await mysql.locator('summary').click();
  const cert = mysql.getByLabel('클라이언트 인증서 경로', { exact: true });
  const key = mysql.getByLabel('클라이언트 개인 키 경로', { exact: true });
  await cert.fill('fixture.pem');
  assert.equal(await key.evaluate(el => el.required), true);
  await transport.selectOption('tcp');
  await mysql.getByText(/TLS 전송 보호/).waitFor();
  await transport.selectOption('tls');
  assert.equal(await cert.inputValue(), 'fixture.pem');
  await cert.fill('');
  await focus(cert);
  assert.equal(await key.evaluate(el => el.required), false);
  await page.setViewportSize({ width: 440, height: 410 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await key.focus();
  const save = mysql.getByRole('button', named('저장'));
  assert.ok(await save.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight));
  await capture(mysql, 'mysql-narrow');
  await save.click();
  await mysql.waitFor({ state: 'detached' });
  const saved = await invoke('list_mysql_profiles', { projectId });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].settings.tls, true);
  assert.equal(saved[0].settings.database, 'orders');
  assert.equal(saved[0].settings.client_certificate_path, null);

  await page.setViewportSize({ width: 950, height: 620 });
  await open();
  await capture(picker, 'database-picker-dark');
  await page.setViewportSize({ width: 420, height: 390 });
  await search.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await focus(engine('PostgreSQL'));
  await page.keyboard.press('End');
  await focus(engine('Redis'));
  await capture(picker, 'database-picker-narrow');
  await picker.getByRole('button', named('주소로 빠른 연결')).click();
  await focus(dialog('빠른 연결').getByLabel('연결 주소'));
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1150, height: 760 });
  await page.getByRole('button', named('명령 팔레트')).click();
  const palette = page.getByRole('combobox', named('명령 검색'));
  await palette.fill('마리아 3306 추가');
  await palette.press('Enter');
  await focus(name);
  await page.keyboard.press('Escape');
  await mysql.waitFor({ state: 'detached' });
  assert.equal(await page.locator('dialog[open]').count(), 0);
}

runDatabaseWorkspace(verify)
  .then(() => console.log('Database picker passed including all engine forms, keyboard input, profile save and compact dark layout.'))
  .catch(error => { console.error(error); process.exitCode = 1; });
