/* Run against an isolated Windows StackPort instance. The Python fixture needs pyftpdlib and pyOpenSSL. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { emitDesktopFileDrop } = require('./desktop-file-drop.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep), 'Use an isolated test workspace.');

async function withFixture(mode, task, proxyMode) {
  const fixture = fs.mkdtempSync(path.join(root, `ftp-${mode}-`));
  const args = [path.join(__dirname, 'ftp_fixture.py'), mode, fixture];
  if (proxyMode) args.push('--proxy', proxyMode);
  const server = spawn(process.env.STACKPORT_FTP_PYTHON || 'python', args, {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let serverErrors = '';
  server.stderr.on('data', chunk => { serverErrors += chunk.toString(); });
  const lines = createInterface({ input: server.stdout });
  const exited = once(server, 'close');
  try {
    const { port, proxy } = await Promise.race([
      once(lines, 'line').then(([configuration]) => JSON.parse(configuration)),
      exited.then(([code]) => { throw new Error(`FTP fixture exited (${code}). ${serverErrors}`); }),
    ]);
    assert.ok(Number.isInteger(port) && port > 0);
    await task(port, fixture, proxy);
  } finally {
    lines.close();
    server.kill();
    await exited;
  }
}

async function main() {
  const client = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = client.contexts()[0].pages()[0];
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    await page.getByRole('button', { name: '파일 탐색', exact: true }).click();
    const local = page.getByRole('region', { name: '로컬 파일', exact: true });
    const remote = page.getByRole('region', { name: '원격 파일', exact: true });
    const connect = page.getByRole('dialog', { name: 'FTP / FTPS 연결', exact: true });
    const start = connect.getByRole('button', { name: '연결', exact: true });
    const open = page.getByRole('button', { name: 'FTP / FTPS 연결', exact: true });
    const folders = path.join(root, 'local');
    fs.mkdirSync(folders);
    const uploadData = randomBytes(280 * 1024);
    fs.writeFileSync(path.join(folders, 'upload.bin'), uploadData);
    await local.getByLabel('로컬 파일 경로', { exact: true }).fill(folders);
    await local.getByRole('button', { name: '이동', exact: true }).click();
    await local.getByText('upload.bin', { exact: true }).waitFor();

    const fill = async (mode, port) => {
      await open.click();
      await connect.getByLabel('프로토콜').selectOption(mode);
      await connect.getByLabel('호스트', { exact: true }).fill('127.0.0.1');
      await connect.getByLabel('포트', { exact: true }).fill(String(port));
      await connect.getByLabel('사용자 이름', { exact: true }).fill('fixture');
      await connect.getByLabel('암호', { exact: true }).fill('fixture-secret');
    };
    const enterFolder = async (alreadyOpened = false) => {
      try { await connect.waitFor({ state: 'hidden', timeout: 20000 }); }
      catch (error) { throw new Error(await connect.getByRole('alert').allTextContents(), { cause: error }); }
      if (!alreadyOpened) await remote.getByRole('button', { name: '자료', exact: true }).click();
      await remote.getByText('다운로드.bin', { exact: true }).waitFor();
      assert.equal(await remote.getByLabel('원격 파일 경로', { exact: true }).inputValue(), '/자료');
    };
    const close = async mode => {
      await page.getByRole('button', { name: `${mode} 연결 끊기`, exact: true }).click();
      await open.waitFor();
    };
    const download = async (fixture, target, checkCollision = false) => {
      const dialog = page.getByRole('dialog', { name: 'FTP 파일 다운로드', exact: true });
      await remote.getByRole('button', { name: '다운로드.bin 다운로드', exact: true }).click();
      const destination = dialog.getByLabel('로컬 저장 경로');
      const submit = dialog.getByRole('button', { name: '다운로드', exact: true });
      if (checkCollision) {
        await destination.fill(path.join(folders, 'upload.bin'));
        await submit.click();
        await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
        assert.deepEqual(fs.readFileSync(path.join(folders, 'upload.bin')), uploadData);
      }
      await destination.fill(target);
      await submit.click();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(fs.readFileSync(target), fs.readFileSync(path.join(fixture, 'remote', '자료', '다운로드.bin')));
    };
    const cancelDownload = async () => {
      await remote.getByRole('button', { name: 'slow.bin 다운로드', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'FTP 파일 다운로드', exact: true });
      await dialog.getByRole('button', { name: '다운로드', exact: true }).click();
      await dialog.getByRole('button', { name: '다운로드 중단', exact: true }).click();
      await dialog.getByText('다운로드가 중단되었습니다.', { exact: true }).waitFor();
      assert.equal(fs.existsSync(path.join(folders, 'slow.bin')), false);
      assert.equal(fs.readdirSync(folders).some(name => name.startsWith('.stackport-ftp-')), false);
      await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    };
    const upload = async (fixture, sourceName) => {
      const dialog = page.getByRole('dialog', { name: 'FTP 파일 업로드', exact: true });
      const success = page.getByRole('status').filter({ hasText: '업로드 완료' });
      await local.getByRole('button', { name: `${sourceName} 업로드`, exact: true }).click();
      await dialog.getByRole('button', { name: '업로드', exact: true }).click();
      try { await dialog.waitFor({ state: 'hidden', timeout: 10000 }); }
      catch (error) { throw new Error(await dialog.ariaSnapshot(), { cause: error }); }
      await success.waitFor();
      const folder = path.join(fixture, 'remote', '자료');
      const uploaded = fs.readdirSync(folder).filter(name => !['다운로드.bin', 'upload.bin', 'slow.bin'].includes(name));
      assert.equal(uploaded.length, 1);
      assert.equal(fs.readFileSync(path.join(folder, 'upload.bin'), 'utf8'), 'original');
      await remote.getByText(uploaded[0], { exact: true }).waitFor();
      return fs.readFileSync(path.join(folder, uploaded[0]));
    };

    const verifyMutations = async fixture => {
      const server = path.join(fixture, 'remote', '자료');
      const original = path.join(server, '다운로드.bin');
      const folderName = '보관 폴더';
      const renamed = '새 이름.bin';
      const target = path.join(server, folderName);
      const dismiss = dialog => dialog.getByRole('button', { name: '취소', exact: true }).click();

      await remote.getByRole('button', { name: '새 폴더', exact: true }).click();
      const create = page.getByRole('dialog', { name: '원격 새 폴더', exact: true });
      await create.getByLabel('폴더 이름').fill('upload.bin');
      const make = create.getByRole('button', { name: '만들기', exact: true });
      await make.click();
      await create.getByRole('alert').getByText(/같은 이름/).waitFor();
      assert.equal(fs.readFileSync(path.join(server, 'upload.bin'), 'utf8'), 'original');
      await create.getByLabel('폴더 이름').fill(folderName);
      await make.click();
      await create.waitFor({ state: 'hidden' });
      await remote.getByRole('button', { name: folderName, exact: true }).waitFor();
      assert.ok(fs.statSync(target).isDirectory());

      const beginRename = () => remote.getByRole('button', { name: '다운로드.bin 이름 변경', exact: true }).click();
      const rename = page.getByRole('dialog', { name: '원격 이름 변경', exact: true });
      const applyName = rename.getByRole('button', { name: '이름 변경', exact: true });
      await beginRename();
      fs.appendFileSync(original, Buffer.from([9, 8, 7]));
      const expected = fs.readFileSync(original);
      await rename.getByLabel('새 이름').fill(renamed);
      await applyName.click();
      await rename.getByRole('alert').getByText(/선택한 원격 항목이 바뀌었습니다/).waitFor();
      assert.equal(fs.existsSync(path.join(server, renamed)), false);
      await dismiss(rename);
      await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
      await beginRename();
      await rename.getByLabel('새 이름').fill('UPLOAD.BIN');
      await applyName.click();
      await rename.getByRole('alert').getByText(/같은 이름/).waitFor();
      await rename.getByLabel('새 이름').fill(renamed);
      await applyName.click();
      await rename.waitFor({ state: 'hidden' });
      await remote.getByText(renamed, { exact: true }).waitFor();
      assert.equal(fs.existsSync(original), false);
      assert.deepEqual(fs.readFileSync(path.join(server, renamed)), expected);

      await remote.getByRole('button', { name: `${renamed} 다른 폴더로 이동`, exact: true }).click();
      const move = page.getByRole('dialog', { name: '원격 이동', exact: true });
      const applyMove = move.getByRole('button', { name: '이동', exact: true });
      assert.equal(await applyMove.isDisabled(), true);
      await move.getByLabel('하위 대상 폴더').selectOption(`/자료/${folderName}`);
      const confirmed = move.getByLabel('확인한 이동 경로');
      await confirmed.waitFor();
      assert.equal(await confirmed.textContent(), `/자료/${folderName}/${renamed}`);
      assert.equal(await remote.getByLabel('원격 파일 경로', { exact: true }).inputValue(), '/자료');
      if (process.env.STACKPORT_TEST_SCREENSHOT) await move.screenshot({ path: path.join(root, 'ftp-remote-move.png') });
      fs.writeFileSync(path.join(target, renamed), 'preserve this file');
      await applyMove.click();
      await move.getByRole('alert').getByText(/같은 이름/).waitFor();
      assert.equal(fs.readFileSync(path.join(target, renamed), 'utf8'), 'preserve this file');
      fs.unlinkSync(path.join(target, renamed));
      await applyMove.click();
      await move.waitFor({ state: 'hidden' });
      await remote.getByText(renamed, { exact: true }).waitFor({ state: 'hidden' });
      assert.deepEqual(fs.readFileSync(path.join(target, renamed)), expected);

      const remove = page.getByRole('alertdialog', { name: '원격 항목 삭제', exact: true });
      const beginRemove = name => remote.getByRole('button', { name: `${name} 삭제`, exact: true }).click();
      const applyRemove = remove.getByRole('button', { name: '영구 삭제', exact: true });
      await beginRemove(folderName);
      await applyRemove.click();
      await remove.getByRole('alert').getByText(/빈 폴더만/).waitFor();
      assert.ok(fs.existsSync(path.join(target, renamed)));
      await dismiss(remove);
      await remote.getByRole('button', { name: folderName, exact: true }).click();
      await beginRemove(renamed);
      assert.equal(await remove.getByRole('button', { name: '취소', exact: true }).evaluate(button => button === document.activeElement), true);
      if (process.env.STACKPORT_TEST_SCREENSHOT) await remove.screenshot({ path: path.join(root, 'ftp-remote-delete.png') });
      await page.keyboard.press('Escape');
      await remove.waitFor({ state: 'hidden' });
      assert.ok(fs.existsSync(path.join(target, renamed)));
      await beginRemove(renamed);
      await applyRemove.click();
      await remove.waitFor({ state: 'hidden' });
      assert.equal(fs.existsSync(path.join(target, renamed)), false);
      await remote.getByRole('button', { name: '원격 파일 상위 폴더', exact: true }).click();
      const renamedFolder = '옮길 폴더';
      await remote.getByRole('button', { name: `${folderName} 이름 변경`, exact: true }).click();
      await rename.getByLabel('새 이름').fill(renamedFolder);
      await applyName.click();
      await rename.waitFor({ state: 'hidden' });
      assert.equal(fs.existsSync(target), false);
      assert.ok(fs.statSync(path.join(server, renamedFolder)).isDirectory());

      const parentName = '대상 폴더';
      fs.mkdirSync(path.join(server, parentName));
      await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
      await remote.getByRole('button', { name: parentName, exact: true }).waitFor();
      await remote.getByRole('button', { name: `${renamedFolder} 다른 폴더로 이동`, exact: true }).click();
      const chooseChild = move.getByLabel('하위 대상 폴더');
      await chooseChild.selectOption(`/자료/${renamedFolder}`);
      await applyMove.click();
      await move.getByRole('alert').getByText(/자기 자신이나 하위 폴더로 이동할 수 없습니다/).waitFor();
      await move.getByRole('button', { name: '상위 폴더', exact: true }).click();
      await chooseChild.selectOption(`/자료/${parentName}`);
      await applyMove.click();
      await move.waitFor({ state: 'hidden' });
      const movedFolder = path.join(server, parentName, renamedFolder);
      assert.ok(fs.statSync(movedFolder).isDirectory());
      await remote.getByRole('button', { name: parentName, exact: true }).click();
      await beginRemove(renamedFolder);
      await applyRemove.click();
      await remove.waitFor({ state: 'hidden' });
      assert.equal(fs.existsSync(movedFolder), false);
      assert.equal(fs.readFileSync(path.join(server, 'upload.bin'), 'utf8'), 'original');
    };

    const selectFiles = async (pane, names) => {
      await pane.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
      for (const name of names) await pane.getByRole('checkbox', { name: `${name} 선택`, exact: true }).check();
    };
    const transferQueue = action => page.getByRole('dialog', { name: `파일 일괄 ${action}`, exact: true });
    const dragged = (pane, name) => pane.locator('.files-entry[draggable="true"]').filter({ hasText: name });
    const selectQueue = async (pane, names, action) => {
      await selectFiles(pane, names);
      await pane.getByRole('button', { name: `선택 ${names.length}개 ${action}`, exact: true }).click();
      return transferQueue(action);
    };
    const itemStatus = (queue, name, status) => queue.getByRole('listitem').filter({ hasText: name }).getByText(status, { exact: true });
    const dismissQueue = async queue => {
      await queue.getByRole('button', { name: '닫기', exact: true }).click();
      await queue.waitFor({ state: 'hidden' });
    };
    const reconnectQueue = async (queue, port, deniedFolder, expectedFolder = '/자료') => {
      await queue.getByRole('button', { name: 'FTPS 다시 연결', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'FTP / FTPS 다시 연결', exact: true });
      const original = dialog.getByLabel('원격 시작 폴더', { exact: true });
      const hostname = dialog.getByLabel('호스트', { exact: true });
      const password = dialog.getByLabel('암호', { exact: true });
      assert.equal(await original.inputValue(), expectedFolder);
      assert.equal(await original.evaluate(input => input.readOnly), true);
      assert.equal(await hostname.inputValue(), '127.0.0.1');
      assert.equal(await hostname.evaluate(input => input.readOnly), true);
      assert.equal(await dialog.getByLabel('포트', { exact: true }).inputValue(), String(port));
      assert.equal(await password.inputValue(), '');
      await password.fill('fixture-secret');
      const connectAgain = dialog.getByRole('button', { name: '연결', exact: true });
      if (deniedFolder) {
        fs.writeFileSync(deniedFolder, 'temporarily denied');
        try {
          await connectAgain.click();
          await dialog.getByRole('alert').getByText(/기존 대기열의 원격 폴더를 확인할 수 없습니다/).waitFor();
        } finally {
          fs.unlinkSync(deniedFolder);
        }
      }
      await connectAgain.click();
      await dialog.waitFor({ state: 'hidden' });
      await queue.getByText('원래 FTPS 대상에 다시 연결했습니다.', { exact: true }).waitFor();
    };

    const verifyDrag = async fixture => {
      const serverFolder = path.join(fixture, 'remote', '자료');
      const childName = '원격 드롭 폴더';
      const child = path.join(serverFolder, childName);
      const localChildName = '로컬 드롭 폴더';
      const localChild = path.join(folders, localChildName);
      const names = ['drag-one.bin', 'drag-two.bin'];
      for (const name of names) fs.writeFileSync(path.join(folders, name), `data for ${name}`);
      fs.mkdirSync(child);
      fs.mkdirSync(localChild);
      await local.getByRole('button', { name: '로컬 파일 새로고침', exact: true }).click();
      await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
      await remote.getByRole('button', { name: childName, exact: true }).waitFor();

      const upload = transferQueue('업로드');
      const remotePath = remote.getByLabel('원격 파일 경로', { exact: true });
      await dragged(local, names[0]).dragTo(local.getByLabel('로컬 파일 경로', { exact: true }));
      assert.equal(await upload.count(), 0);

      const staleDrag = await page.evaluateHandle(() => new DataTransfer());
      try {
        await dragged(local, names[0]).dispatchEvent('dragstart', { dataTransfer: staleDrag });
        assert.ok(await staleDrag.evaluate(transfer => transfer.getData('application/x-stackport-files')));
        await page.getByRole('button', { name: 'SFTP 보기', exact: true }).click();
        await page.getByRole('button', { name: 'FTP / FTPS 보기', exact: true }).click();
        await remotePath.dispatchEvent('drop', { dataTransfer: staleDrag });
        assert.equal(await upload.count(), 0, 'Switching protocols invalidates the old drag.');
      } finally {
        await staleDrag.dispose();
      }

      await selectFiles(local, names);
      await dragged(local, names[1]).dragTo(remote.getByRole('button', { name: childName, exact: true }));
      await upload.getByText(`/자료/${childName}`, { exact: true }).waitFor();
      assert.deepEqual(await upload.getByRole('listitem').locator('strong').allTextContents(), names);
      assert.deepEqual(fs.readdirSync(child), []);
      if (process.env.STACKPORT_TEST_SCREENSHOT) await upload.screenshot({ path: path.join(root, 'ftp-drag-queue.png') });
      await upload.getByRole('button', { name: '업로드 시작', exact: true }).click();
      await upload.getByText('2개 · 완료 2개', { exact: true }).waitFor();
      for (const name of names) {
        const saved = fs.readdirSync(child).find(file => file.startsWith(`${name}.`));
        assert.ok(saved);
        assert.equal(fs.readFileSync(path.join(child, saved), 'utf8'), `data for ${name}`);
        assert.equal(fs.readdirSync(serverFolder).some(file => file.startsWith(`${name}.`)), false);
      }
      await dismissQueue(upload);

      const download = transferQueue('다운로드');
      const remoteName = '다운로드.bin';
      const downloaded = path.join(localChild, remoteName);
      await dragged(remote, remoteName).dragTo(local.getByRole('button', { name: localChildName, exact: true }));
      const destination = download.getByLabel('로컬 저장 폴더');
      await destination.waitFor();
      assert.equal(await destination.inputValue(), localChild);
      assert.equal(fs.existsSync(downloaded), false);
      await download.getByRole('button', { name: '다운로드 시작', exact: true }).click();
      await itemStatus(download, remoteName, '완료').waitFor();
      assert.deepEqual(fs.readFileSync(downloaded), fs.readFileSync(path.join(serverFolder, remoteName)));
      await dismissQueue(download);

      const layout = await page.context().newCDPSession(page);
      try {
        await layout.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 760, deviceScaleFactor: 1, mobile: false });
        const switchPane = page.getByRole('button', { name: '원격 파일 보기', exact: true });
        await switchPane.waitFor();
        const before = fs.readdirSync(serverFolder).sort();
        await dragged(local, names[0]).dragTo(switchPane);
        await upload.getByText('/자료', { exact: true }).waitFor();
        await itemStatus(upload, names[0], '대기').waitFor();
        await dismissQueue(upload);
        assert.deepEqual(fs.readdirSync(serverFolder).sort(), before, 'Closing the review never uploads.');
      } finally {
        await layout.send('Emulation.clearDeviceMetricsOverride');
        await layout.detach();
      }
    };

    const verifyDesktopDrop = async fixture => {
      const folderName = '탐색기 업로드 폴더';
      const targetFolder = path.join(fixture, 'remote', '자료', folderName);
      fs.mkdirSync(targetFolder);
      const sourceFolder = path.join(root, 'explorer-drop');
      fs.mkdirSync(sourceFolder, { recursive: true });
      const names = ['탐색기 한글.txt', 'explorer-file.bin'];
      const sources = names.map(name => path.join(sourceFolder, name));
      for (const [index, source] of sources.entries()) fs.writeFileSync(source, Buffer.from([index, 21, 2, 9]));

      await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
      const target = remote.getByRole('button', { name: folderName, exact: true });
      await target.waitFor();
      const queue = transferQueue('업로드');
      await emitDesktopFileDrop(page, local.getByLabel('로컬 파일 경로', { exact: true }), sources);
      assert.equal(await queue.count(), 0, 'Dropping on the local pane does not queue an upload.');
      await emitDesktopFileDrop(page, target, [sourceFolder]);
      await page.getByRole('alert').getByText(/전송할 수 있는 일반 파일이 없습니다/).waitFor();
      await emitDesktopFileDrop(page, target, [...sources, sourceFolder, path.join(sourceFolder, 'missing.bin'), sources[0]]);
      await queue.getByText(`/자료/${folderName}`, { exact: true }).waitFor();
      await queue.getByText(/2개 항목은 일반 파일이 아니거나 접근할 수 없어 제외/).waitFor();
      assert.deepEqual(await queue.getByRole('listitem').locator('strong').allTextContents(), names);
      assert.deepEqual(fs.readdirSync(targetFolder), []);
      if (process.env.STACKPORT_TEST_SCREENSHOT) await queue.screenshot({ path: path.join(root, 'explorer-upload-review.png') });
      await queue.getByRole('button', { name: '업로드 시작', exact: true }).click();
      await queue.getByText('2개 · 완료 2개', { exact: true }).waitFor();
      for (const [index, name] of names.entries()) {
        const saved = fs.readdirSync(targetFolder).find(file => file.startsWith(`${name}.`));
        assert.ok(saved);
        assert.deepEqual(fs.readFileSync(path.join(targetFolder, saved)), fs.readFileSync(sources[index]));
      }
      await dismissQueue(queue);
    };

    if (process.env.STACKPORT_FTP_SESSION_ONLY === '1') {
      await page.setViewportSize({ width: 1440, height: 900 });
      const sessions = page.locator('#explorer-sessions');
      const opened = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.hostname === 'ipc.localhost' && url.pathname === '/open_ftp') opened.push(url.pathname);
      });
      for (const mode of ['ftp', 'explicit_tls', 'implicit_tls']) {
        await withFixture(mode, async (port, fixture) => {
          const label = mode === 'ftp' ? 'FTP' : 'FTPS';
          const parent = path.join(fixture, 'remote', '자료');
          const nested = path.join(parent, '분기', '하위');
          fs.mkdirSync(nested, { recursive: true });
          fs.writeFileSync(path.join(nested, '하위 파일.txt'), 'nested');
          await fill(mode, port);
          if (mode === 'ftp') await connect.getByLabel('평문 전송을 허용합니다').check();
          else {
            await connect.getByText('전송 설정', { exact: true }).click();
            await connect.getByLabel('추가 신뢰 CA 인증서 (선택)').fill(path.join(fixture, 'ca.pem'));
          }
          await start.click();
          await enterFolder();
          const count = opened.length;
          const treeName = '원격 파일 폴더 트리';
          const tree = remote.getByRole('tree', { name: treeName, exact: true });
          const item = name => tree.getByRole('treeitem', { name, exact: true });
          const toggle = remote.getByRole('button', { name: treeName, exact: true });
          const address = remote.getByLabel('원격 파일 경로', { exact: true });
          assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
          await toggle.click();
          await item('/자료').waitFor();
          await item('분기').press('ArrowRight');
          await item('하위').waitFor();
          assert.equal(await address.inputValue(), '/자료');
          await remote.getByText('다운로드.bin', { exact: true }).waitFor();
          const uploadDialog = page.getByRole('dialog', { name: 'FTP 파일 업로드', exact: true });
          await local.getByRole('button', { name: 'upload.bin 업로드', exact: true }).click();
          assert.equal((await uploadDialog.locator('.files-download-source').innerText()).split('\n').at(-1), '/자료');
          await page.keyboard.press('Escape');
          await uploadDialog.waitFor({ state: 'hidden' });
          await item('하위').press('Enter');
          await remote.getByText('하위 파일.txt', { exact: true }).waitFor();
          assert.equal(await address.inputValue(), '/자료/분기/하위');
          await item('/자료').waitFor();
          await remote.getByRole('button', { name: '원격 파일 뒤로', exact: true }).click();
          await remote.getByText('다운로드.bin', { exact: true }).waitFor();
          assert.equal(await address.inputValue(), '/자료');
          await remote.getByRole('button', { name: '원격 파일 앞으로', exact: true }).click();
          await remote.getByText('하위 파일.txt', { exact: true }).waitFor();
          await remote.getByRole('button', { name: '원격 파일 뒤로', exact: true }).click();
          await remote.getByText('다운로드.bin', { exact: true }).waitFor();
          const row = sessions.getByRole('button', { name: label + ' 파일 탐색으로 이동', exact: true });
          await row.waitFor();
          assert.doesNotMatch(await sessions.evaluate(node => node.outerHTML), /fixture|127\.0\.0\.1|자료|다운로드/);
          await page.getByRole('button', { name: 'SFTP 보기', exact: true }).click();
          await row.click();
          await remote.getByText('다운로드.bin', { exact: true }).waitFor();
          await tree.waitFor();
          assert.equal(await remote.getByLabel('원격 파일 경로', { exact: true }).inputValue(), '/자료');
          assert.equal(await row.getAttribute('aria-current'), 'true');
          assert.equal(opened.length, count, 'Switching must not open another FTP session');
          await close(label);
          await sessions.waitFor({ state: 'detached' });
        });
      }
      assert.equal(opened.length, 3);
      assert.deepEqual(pageErrors, []);
      console.log('FTP, explicit and implicit FTPS folder expansion, transfer destinations, navigation history and workspace switching passed without reconnecting.');
      return;
    }

    await withFixture('ftp', async (port, fixture) => {
      await fill('ftp', port);
      assert.equal(await start.isDisabled(), true);
      await connect.getByLabel('평문 전송을 허용합니다').check();
      await start.click();
      await enterFolder();
      await download(fixture, path.join(folders, 'passive.bin'), true);
      await cancelDownload();
      assert.deepEqual(await upload(fixture, 'upload.bin'), uploadData);
      await page.getByRole('button', { name: 'SFTP 보기', exact: true }).click();
      await page.getByRole('button', { name: 'FTP / FTPS 보기', exact: true }).click();
      assert.equal(await remote.getByLabel('원격 파일 경로', { exact: true }).inputValue(), '/자료');
      if (process.env.STACKPORT_TEST_SCREENSHOT) await page.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
      await verifyDrag(fixture);
      await verifyDesktopDrop(fixture);
      await close('FTP');
    });

    await withFixture('active', async (port, fixture) => {
      fs.writeFileSync(path.join(folders, '줄바꿈.txt'), 'one\ntwo\r\n');
      await local.getByRole('button', { name: '로컬 파일 새로고침', exact: true }).click();
      await fill('ftp', port);
      await connect.getByLabel('평문 전송을 허용합니다').check();
      await connect.getByText('전송 설정', { exact: true }).click();
      await connect.getByLabel('데이터 연결').selectOption('active');
      await connect.getByLabel('파일 전송 형식').selectOption('ascii');
      await connect.getByLabel('경로 인코딩').selectOption('korean');
      await start.click();
      await enterFolder();
      const text = await upload(fixture, '줄바꿈.txt');
      assert.equal(text.toString().replaceAll('\r\n', '\n'), 'one\ntwo\n');
      await verifyMutations(fixture);
      await close('FTP');
    });

    await withFixture('queue', async (port, fixture) => {
      await fill('ftp', port);
      await connect.getByLabel('평문 전송을 허용합니다').check();
      await start.click();
      await enterFolder();
      const downloadFolder = fs.mkdtempSync(path.join(root, 'ftp-paused-'));
      const names = ['01-slow.bin', '03-after.bin'];
      const queue = await selectQueue(remote, names, '다운로드');
      await queue.getByLabel('로컬 저장 폴더').fill(downloadFolder);
      await queue.getByRole('button', { name: '다운로드 시작', exact: true }).click();
      await queue.getByRole('button', { name: '전송 중지', exact: true }).click();
      await itemStatus(queue, names[0], '중단').waitFor();
      await itemStatus(queue, names[1], '대기').waitFor();
      assert.deepEqual(fs.readdirSync(downloadFolder), []);
      await queue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
      await queue.getByRole('button', { name: '일시정지', exact: true }).click();
      const resume = queue.getByRole('button', { name: '전송 재개', exact: true });
      await resume.waitFor();
      await itemStatus(queue, names[0], '완료').waitFor();
      await itemStatus(queue, names[1], '대기').waitFor();
      assert.deepEqual(fs.readdirSync(downloadFolder), [names[0]]);
      assert.ok(await queue.getByLabel('로컬 저장 폴더').isDisabled());
      await resume.click();
      for (const name of names) {
        await itemStatus(queue, name, '완료').waitFor();
        assert.deepEqual(fs.readFileSync(path.join(downloadFolder, name)), fs.readFileSync(path.join(fixture, 'remote', '자료', name)));
      }
      await dismissQueue(queue);
      await close('FTP');
    });

    await withFixture('queue_tls', async (port, fixture) => {
      await fill('explicit_tls', port);
      await connect.getByText('전송 설정', { exact: true }).click();
      await connect.getByLabel('추가 신뢰 CA 인증서 (선택)').fill(path.join(fixture, 'ca.pem'));
      await start.click();
      await enterFolder();
      const downloads = ['01-before.bin', '02-disconnect.bin', '03-after.bin', '04-collision.bin'];
      const saveTo = fs.mkdtempSync(path.join(root, 'ftps-recovery-'));
      const collision = path.join(saveTo, downloads[3]);
      fs.writeFileSync(collision, 'preserve original');
      const downloadQueue = await selectQueue(remote, downloads, '다운로드');
      await downloadQueue.getByLabel('로컬 저장 폴더').fill(saveTo);
      await downloadQueue.getByRole('button', { name: '다운로드 시작', exact: true }).click();
      await itemStatus(downloadQueue, downloads[0], '완료').waitFor();
      await itemStatus(downloadQueue, downloads[1], '실패').waitFor();
      await itemStatus(downloadQueue, downloads[2], '대기').waitFor();
      assert.deepEqual(fs.readdirSync(saveTo).sort(), [downloads[0], downloads[3]]);

      await reconnectQueue(downloadQueue, port, path.join(fixture, 'deny-folder'));
      await downloadQueue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
      await itemStatus(downloadQueue, downloads[2], '완료').waitFor();
      await itemStatus(downloadQueue, downloads[3], '실패').waitFor();
      assert.equal(fs.readFileSync(collision, 'utf8'), 'preserve original');
      fs.unlinkSync(collision);
      await downloadQueue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
      await downloadQueue.getByText('4개 · 완료 4개', { exact: true }).waitFor();
      for (const name of downloads) {
        assert.deepEqual(fs.readFileSync(path.join(saveTo, name)), fs.readFileSync(path.join(fixture, 'remote', '자료', name)));
      }
      await dismissQueue(downloadQueue);

      const uploads = ['01-upload.bin', '02-upload-unknown.bin', '03-upload.bin'];
      const serverFolder = path.join(fixture, 'remote', '자료');
      const uploadFolderName = '다시 연결할 폴더';
      const uploadFolder = path.join(serverFolder, uploadFolderName);
      fs.mkdirSync(uploadFolder);
      for (const name of uploads) fs.writeFileSync(path.join(folders, name), `data for ${name}`);
      await local.getByRole('button', { name: '로컬 파일 새로고침', exact: true }).click();
      await local.getByText(uploads[2], { exact: true }).waitFor();
      await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
      await selectFiles(local, uploads);
      await dragged(local, uploads[2]).dragTo(remote.getByRole('button', { name: uploadFolderName, exact: true }));
      const uploadQueue = transferQueue('업로드');
      await uploadQueue.getByText(`/자료/${uploadFolderName}`, { exact: true }).waitFor();
      assert.deepEqual(fs.readdirSync(uploadFolder), []);
      await uploadQueue.getByRole('button', { name: '업로드 시작', exact: true }).click();
      await itemStatus(uploadQueue, uploads[0], '완료').waitFor();
      await itemStatus(uploadQueue, uploads[1], '저장 미확인').waitFor();
      await itemStatus(uploadQueue, uploads[2], '대기').waitFor();
      await reconnectQueue(uploadQueue, port, undefined, `/자료/${uploadFolderName}`);
      await uploadQueue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
      await itemStatus(uploadQueue, uploads[2], '완료').waitFor();
      await itemStatus(uploadQueue, uploads[1], '저장 미확인').waitFor();
      for (const name of uploads) {
        const matches = fs.readdirSync(uploadFolder).filter(file => file.startsWith(`${name}.`));
        assert.equal(matches.length, 1, `Only one upload attempted for ${name}`);
        assert.equal(fs.readFileSync(path.join(uploadFolder, matches[0]), 'utf8'), `data for ${name}`);
        assert.equal(fs.readdirSync(serverFolder).some(file => file.startsWith(`${name}.`)), false);
      }
      if (process.env.STACKPORT_TEST_SCREENSHOT) await uploadQueue.screenshot({ path: path.join(root, 'ftp-queue-recovery.png') });
      assert.equal(await uploadQueue.getByRole('button', { name: '남은 파일 전송', exact: true }).count(), 0);
      await uploadQueue.getByRole('button', { name: '확인', exact: true }).click();
      await uploadQueue.waitFor({ state: 'hidden' });
      await close('FTPS');
    });

    await withFixture('resume_tls', async (port, fixture) => {
      await fill('explicit_tls', port);
      await connect.getByText('전송 설정', { exact: true }).click();
      await connect.getByLabel('추가 신뢰 CA 인증서 (선택)').fill(path.join(fixture, 'ca.pem'));
      await start.click();
      await enterFolder();
      const serverFolder = path.join(fixture, 'remote', '자료');
      const target = fs.mkdtempSync(path.join(root, 'ftps-resume-'));
      for (const name of ['resume.bin', 'resume-time.bin', 'resume-overlap.bin', 'resume-local.bin', 'resume-unsupported.bin', 'resume-close.bin']) {
        const file = path.join(serverFolder, name);
        const destination = path.join(target, name);
        const queue = await selectQueue(remote, [name], '다운로드');
        await queue.getByLabel('로컬 저장 폴더').fill(target);
        await queue.getByRole('button', { name: '다운로드 시작', exact: true }).click();
        await queue.getByText(/이미 받은 262,144 B를 보관했습니다/).waitFor();
        assert.equal(fs.existsSync(destination), false);
        const staged = fs.readdirSync(target).filter(name => name.startsWith('.stackport-ftp-'));
        assert.equal(staged.length, 1);
        assert.equal(fs.statSync(path.join(target, staged[0])).size, 256 * 1024);
        assert.equal(await queue.getByLabel('로컬 저장 폴더').isDisabled(), true);

        if (name === 'resume-close.bin') {
          await dismissQueue(queue);
          const deadline = Date.now() + 4000;
          while (fs.existsSync(path.join(target, staged[0])) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          assert.equal(fs.existsSync(path.join(target, staged[0])), false);
          break;
        }

        if (name === 'resume-time.bin' || name === 'resume-overlap.bin') {
          const stat = fs.statSync(file);
          const bytes = fs.readFileSync(file);
          bytes[220 * 1024] ^= 0xff;
          fs.writeFileSync(file, bytes);
          const changed = name === 'resume-time.bin' ? new Date(stat.mtimeMs + 8000) : stat.mtime;
          fs.utimesSync(file, stat.atime, changed);
        }
        if (name === 'resume-local.bin') {
          const stagedPath = path.join(target, staged[0]);
          const bytes = fs.readFileSync(stagedPath);
          bytes[0] ^= 0xff;
          fs.writeFileSync(stagedPath, bytes);
        }
        if (name === 'resume-unsupported.bin') fs.writeFileSync(path.join(fixture, 'deny-rest'), 'disabled');

        await reconnectQueue(queue, port);
        await queue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
        try { await itemStatus(queue, name, '완료').waitFor({ timeout: 15000 }); }
        catch (error) { throw new Error(`Retry of ${name}: ${await queue.ariaSnapshot()}`, { cause: error }); }
        assert.deepEqual(fs.readFileSync(destination), fs.readFileSync(file));
        assert.equal(fs.readdirSync(target).some(name => name.startsWith('.stackport-ftp-')), false);
        const attempts = fs.readFileSync(path.join(fixture, 'download-offsets.txt'), 'utf8').trim().split(/\r?\n/)
          .filter(line => line.startsWith(`${name}:`)).map(line => Number(line.split(':')[1]));
        if (name === 'resume.bin') {
          assert.deepEqual(attempts, [0, 192 * 1024]);
          await queue.getByText('262,144 B 지점부터 이어받았습니다.').waitFor();
          if (process.env.STACKPORT_TEST_SCREENSHOT) await queue.screenshot({ path: path.join(root, 'ftp-download-resume.png') });
        } else if (name === 'resume-overlap.bin') {
          assert.deepEqual(attempts, [0, 192 * 1024, 0]);
          await queue.getByText(/데이터가 달라 처음부터/).waitFor();
        } else {
          assert.deepEqual(attempts, [0, 0]);
          await queue.getByText(/처음부터 받았습니다/).waitFor();
        }
        await dismissQueue(queue);
      }
      await close('FTPS');
    });

    for (const mode of ['explicit_tls', 'implicit_tls']) {
      await withFixture(mode, async (port, fixture) => {
        const quick = page.getByRole('dialog', { name: '빠른 연결', exact: true });
        const implicit = mode === 'implicit_tls';
        const folder = implicit ? '자료' : '없는 폴더';
        const scheme = implicit ? 'ftps' : 'ftpes';
        await page.getByRole('button', { name: '빠른 연결', exact: true }).click();
        await quick.getByLabel('연결 주소', { exact: true }).fill(`${scheme}://fixture@127.0.0.1:${port}/${encodeURIComponent(folder)}`);
        await quick.getByRole('button', { name: 'FTP / FTPS 연결 준비', exact: true }).click();
        assert.equal(await connect.getByRole('combobox', { name: '프로토콜' }).inputValue(), mode);
        assert.equal(await connect.getByLabel('사용자 이름', { exact: true }).inputValue(), 'fixture');
        assert.equal(await connect.getByLabel('원격 시작 폴더', { exact: true }).inputValue(), `/${folder}`);
        await connect.getByLabel('암호', { exact: true }).fill('fixture-secret');
        await start.click();
        await connect.getByRole('alert').getByText(/TLS 핸드셰이크/).waitFor();
        await connect.getByText('전송 설정', { exact: true }).click();
        await connect.getByLabel('추가 신뢰 CA 인증서 (선택)').fill(path.join(fixture, 'ca.pem'));
        await connect.getByLabel('호스트', { exact: true }).fill('localhost');
        await start.click();
        await connect.getByRole('alert').getByText(/TLS 핸드셰이크/).waitFor();
        await connect.getByLabel('호스트', { exact: true }).fill('127.0.0.1');
        await start.click();
        if (!implicit) await remote.getByRole('alert').getByText(/기본 폴더를 표시합니다/).waitFor();
        await enterFolder(implicit);
        await download(fixture, path.join(folders, `${mode}.bin`));
        assert.deepEqual(await upload(fixture, 'upload.bin'), uploadData);
        if (!implicit) {
          await verifyMutations(fixture);
          await remote.getByRole('button', { name: '원격 파일 상위 폴더', exact: true }).click();
          await remote.getByText('upload.bin', { exact: true }).waitFor();
          await verifyDesktopDrop(fixture);
        }
        await close('FTPS');
      });
    }

    for (const auth of ['anonymous', 'authenticated']) {
      await withFixture('explicit_tls', async (port, fixture, proxy) => {
        await fill('explicit_tls', port);
        await connect.getByText('전송 설정', { exact: true }).click();
        const dataMode = connect.getByRole('combobox', { name: '데이터 연결' });
        await dataMode.selectOption('active');
        await connect.getByRole('combobox', { name: '프록시' }).selectOption('socks5');
        assert.equal(await dataMode.inputValue(), 'passive');
        assert.equal(await dataMode.isDisabled(), true);
        await connect.getByLabel('프록시 호스트', { exact: true }).fill('127.0.0.1');
        await connect.getByLabel('프록시 포트', { exact: true }).fill(String(proxy));
        await connect.getByLabel('추가 신뢰 CA 인증서 (선택)').fill(path.join(fixture, 'ca.pem'));
        if (auth === 'authenticated') {
          await start.click();
          await connect.getByRole('alert').getByText(/SOCKS5 프록시를 통한 연결이 거부/).waitFor();
          await connect.getByLabel('프록시 사용자 인증').check();
          await connect.getByLabel('프록시 사용자 이름', { exact: true }).fill('proxy-fixture');
          await connect.getByLabel('프록시 암호', { exact: true }).fill('proxy-fixture-secret');
        }
        await start.click();
        await enterFolder();
        await page.getByText(/SOCKS5 경유/).waitFor();
        await download(fixture, path.join(folders, `socks5-${auth}.bin`));
        assert.deepEqual(await upload(fixture, 'upload.bin'), uploadData);
        if (auth === 'authenticated' && process.env.STACKPORT_TEST_SCREENSHOT) {
          await page.screenshot({ path: path.join(root, 'ftp-socks5.png') });
        }
        await close('FTPS');
        const ports = fs.readFileSync(path.join(fixture, 'proxy-ports.txt'), 'utf8').trim().split(/\r?\n/).map(Number);
        assert.equal(ports[0], port, 'The control socket used the proxy.');
        assert.ok(ports.filter(dataPort => dataPort !== port).length >= 4, 'Lists and transfers used proxied data sockets.');
      }, auth);
    }
    assert.deepEqual(pageErrors, []);
    console.log('Windows FTP and FTPS passed: verified REST restart and fallback, queue recovery, collision protection, verified TLS, encodings, SOCKS5 and quick connect.');
  } finally {
    await client.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
