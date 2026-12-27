/* Start an isolated StackPort app and exercise a synthetic loopback SFTP server. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { Server, utils } = require('ssh2');
const { createHash, generateKeyPairSync } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { requestClose, withSecondDesktopInstance } = require('./desktop-instance.cjs');
const { emitDesktopFileDrop } = require('./desktop-file-drop.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const password = 'fixture-sftp-password';
const passphrase = 'fixture-encrypted-key';
const { STATUS_CODE: code } = utils.sftp;
const posixRename = 'posix-rename@openssh.com';
const relativeLinkTarget = '../문서/<b>보고서</b>.txt';

function requestNativeClose(pid) {
  if (!/^\d+$/.test(pid)) throw new Error('Set STACKPORT_TEST_WINDOW_PID to the isolated app PID.');
  const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SftpEditorTestWindow { [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }'; $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.ProcessName -ne 'stackport' -or $p.MainWindowHandle -eq 0) { throw 'Invalid isolated StackPort window' }; [SftpEditorTestWindow]::PostMessage($p.MainWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null`;
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', script], { stdio: 'pipe' });
}
const htmlSource = '<!doctype html><strong>보고서</strong>';
const jsonSource = '{"제목":"보고서","id":90071992547409931234,"id":1.2300e+25}';
const downloadFixtures = new Map([
  ['대시보드.txt', { data: Buffer.from('0123456789abcdef!') }],
  ['보고서.html', { data: Buffer.from(htmlSource) }],
  ['미리보기.png', { data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMIqIgCAAI+ASOK5tZ4AAAAAElFTkSuQmCC', 'base64') }],
  ['빈 파일.txt', { data: Buffer.alloc(0) }],
  ['전송.bin', { data: Buffer.from(Array.from({ length: 145_000 }, (_, index) => index % 251)) }],
  ['느린 파일.bin', { data: Buffer.alloc(384 * 1024, 17), delay: 70 }],
  ['전송 중 수정.txt', { data: Buffer.from('fixture mutation'), changed: true }],
  ['잘린 파일.txt', { data: Buffer.from('short'), short: true }],
]);

const directory = (filename) => ({ filename, longname: filename, attrs: { mode: 0o40750, uid: 42, gid: 9, mtime: 1700000000, atime: 1700000000 } });
const file = (filename) => {
  const fixture = downloadFixtures.get(filename);
  return { filename, longname: filename, attrs: { mode: 0o100640, size: (fixture?.data.length ?? 17) + (fixture?.short ? 8 : 0), uid: 42, gid: 9, mtime: 1700000000, atime: 1700000000 } };
};

function homeWithoutTypeBits(entries) {
  const listing = entries.map(entry => {
    const attrs = { ...entry.attrs };
    if (entry.filename === '문서' || entry.filename === '대시보드.txt') delete attrs.mode;
    if (entry.filename === '정리') attrs.mode = 0o750;
    return { ...entry, attrs };
  });
  listing.push({ ...file('알려진 링크'), attrs: { mode: 0o120777 } }, { ...file('명명된 파이프'), attrs: { mode: 0o010600 } });
  return listing;
}

function sftpChannel(channel, uploads) {
  if (uploads.treeRequests) {
    for (const operation of ['REALPATH', 'LSTAT', 'OPENDIR']) {
      channel.on(operation, (_, remotePath) => uploads.treeRequests.push([operation, remotePath]));
    }
  }
  const propertyRequests = uploads.homeResolution?.propertyRequests;
  if (propertyRequests) {
    for (const operation of ['REALPATH', 'LSTAT', 'STAT', 'READLINK', 'OPEN', 'OPENDIR']) {
      channel.on(operation, (_, remotePath) => propertyRequests.push([operation, remotePath]));
    }
    channel.on('STAT', id => channel.status(id, code.OP_UNSUPPORTED));
    channel.on('READLINK', (id, remotePath) => {
      if (remotePath !== '/home/stackport/알려진 링크') return channel.status(id, code.FAILURE);
      if (uploads.homeResolution?.denyLink) return channel.status(id, code.OP_UNSUPPORTED, '/private/denied-target');
      channel.name(id, [{ filename: relativeLinkTarget, longname: '', attrs: {} }]);
    });
  }
  const lsetstat = 'lsetstat@openssh.com';
  const extensions = [
    ...(uploads.advertiseEdit ? [posixRename, '1'] : []),
    ...(uploads.advertisePermissions ? [lsetstat, '1'] : []),
  ];
  if (extensions.length) {
    // ssh2's test server sends an extension-free v3 VERSION packet by default.
    const protocol = channel._protocol;
    const sendData = protocol.channelData;
    const fields = extensions.map(value => {
      const data = Buffer.from(value);
      const field = Buffer.alloc(4 + data.length);
      field.writeUInt32BE(data.length);
      data.copy(field, 4);
      return field;
    });
    protocol.channelData = function (id, payload) {
      if (id === channel.outgoing.id && payload.length === 9 && payload[4] === 2) {
        protocol.channelData = sendData;
        const packet = Buffer.concat([payload, ...fields]);
        packet.writeUInt32BE(packet.length - 4);
        channel.outgoing.window -= packet.length - payload.length;
        return sendData.call(this, id, packet);
      }
      return sendData.call(this, id, payload);
    };
  }
  const directories = new Map([
    ['/home', [directory('stackport')]],
    ['/home/stackport', [directory('.'), directory('..'), file('.숨김'), directory('문서'), directory('정리'), ...Array.from(downloadFixtures.keys(), file)]],
    ['/home/stackport/문서', [file('보고서.txt')]],
    ['/home/stackport/정리', [directory('비어 있는 폴더'), directory('삭제 중 변경 폴더')]],
    ['/home/stackport/정리/비어 있는 폴더', [directory('.'), directory('..')]],
    ['/home/stackport/정리/삭제 중 변경 폴더', []],
  ]);
  const handles = new Map();
  let next = 0;
  const lookup = remotePath => {
    const uploaded = uploads.files.get(remotePath);
    if (uploaded) return uploaded;
    const name = remotePath.startsWith('/home/stackport/') ? remotePath.slice('/home/stackport/'.length) : '';
    const fixture = downloadFixtures.get(name);
    return fixture && { ...fixture, attrs: file(name).attrs };
  };
  const directoryAttrs = name => uploads.permissionDirectories.get(name) ?? directory(name).attrs;
  function newHandle(id, value) {
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(++next);
    handles.set(handle.toString('hex'), value);
    channel.handle(id, handle);
  }
  channel.on('REALPATH', (id, requested) => {
    const home = uploads.homeResolution;
    home?.requests.push(requested);
    if (requested === '.' && home?.dotError) return channel.status(id, home.dotError);
    if (requested === '.' && home?.invalid) return channel.name(id, [directory('')]);
    if (requested === '' && home?.emptyError) return channel.status(id, home.emptyError);
    const resolved = requested === '.' || (requested === '' && home) ? '/home/stackport' : uploads.aliases.get(requested) ?? requested;
    if ((directories.has(resolved) || uploads.comparisonDirectories.has(resolved) || lookup(resolved)) && !uploads.unavailableDirectories.has(resolved)) channel.name(id, [directory(resolved)]);
    else channel.status(id, code.NO_SUCH_FILE);
  });
  channel.on('OPENDIR', (id, requested) => {
    uploads.openDirectories++;
    if (uploads.denyTreeListing === requested) return channel.status(id, code.PERMISSION_DENIED, '/private/branch-denied');
    if (uploads.denyHomeListing && requested === '/home/stackport') return channel.status(id, code.PERMISSION_DENIED);
    const entries = directories.get(requested) ?? uploads.comparisonDirectories.get(requested);
    if (!entries) return channel.status(id, code.NO_SUCH_FILE);
    const added = Array.from(uploads.files).filter(([name]) => path.posix.dirname(name) === requested)
      .map(([name, fixture]) => ({ filename: path.posix.basename(name), longname: name, attrs: fixture.attrs }));
    const nested = Array.from(uploads.comparisonDirectories.keys()).filter(name => path.posix.dirname(name) === requested)
      .map(name => ({ ...directory(path.posix.basename(name)), attrs: directoryAttrs(name) }));
    const home = requested === '/home/stackport' && uploads.homeResolution;
    const listed = home?.missingTypeBits ? homeWithoutTypeBits(entries) : entries;
    newHandle(id, { entries: [...listed, ...added, ...nested], home });
  });
  channel.on('READDIR', (id, handle) => {
    const opened = handles.get(handle.toString('hex'));
    const entries = opened?.entries;
    if (!entries) return channel.status(id, code.FAILURE);
    if (opened.home?.failRead && ++opened.home.reads === 3) {
      return channel.status(id, code.PERMISSION_DENIED, '/private/partial-list');
    }
    if (!entries.length) return channel.status(id, code.EOF);
    channel.name(id, entries.splice(0, 2));
  });
  channel.on('CLOSE', (id, handle) => {
    const opened = handles.get(handle.toString('hex'));
    if (opened?.home) {
      opened.home.closes++;
      if (opened.home.failClose) {
        handles.delete(handle.toString('hex'));
        return channel.status(id, code.FAILURE, '/private/failed-close');
      }
    }
    if (opened?.writable && uploads.editRace) {
      const change = uploads.editRace;
      uploads.editRace = null;
      change();
    }
    channel.status(id, handles.delete(handle.toString('hex')) ? code.OK : code.FAILURE);
  });
  channel.on('LSTAT', (id, remotePath) => {
    if (propertyRequests && remotePath === '/home/stackport/알려진 링크') return channel.attrs(id, { mode: 0o120777 });
    if (uploads.homeResolution?.denyStatOnce === remotePath) {
      delete uploads.homeResolution.denyStatOnce;
      return channel.status(id, code.PERMISSION_DENIED, '/private/denied-stat');
    }
    const existing = lookup(remotePath);
    if (directories.has(remotePath) || uploads.comparisonDirectories.has(remotePath)) channel.attrs(id, directoryAttrs(remotePath));
    else if (existing) channel.attrs(id, existing.attrs);
    else channel.status(id, code.NO_SUCH_FILE);
  });
  channel.on('MKDIR', (id, remotePath, attributes) => {
    const name = path.posix.basename(remotePath);
    const parent = path.posix.dirname(remotePath);
    const entries = directories.get(parent) ?? uploads.comparisonDirectories.get(parent);
    if (!entries) return channel.status(id, code.NO_SUCH_FILE);
    if (name === '권한 제한') return channel.status(id, code.PERMISSION_DENIED);
    if (name === '동시 생성') {
      uploads.files.set(remotePath, { data: Buffer.from('keep'), attrs: { ...file('').attrs, size: 4 } });
    }
    if (lookup(remotePath) || directories.has(remotePath) || uploads.comparisonDirectories.has(remotePath)) return channel.status(id, code.FAILURE);
    const entry = directory(name);
    entry.attrs.mode = 0o40000 | attributes.mode;
    if (uploads.comparisonDirectories.has(parent)) uploads.comparisonDirectories.set(remotePath, []);
    else {
      entries.push(entry);
      directories.set(remotePath, []);
    }
    channel.status(id, code.OK);
  });
  channel.on('OPEN', (id, remotePath, flags, attributes) => {
    const { READ, WRITE, CREAT, EXCL } = utils.sftp.OPEN_MODE;
    if (flags === READ) {
      const fixture = lookup(remotePath);
      if (!fixture) return channel.status(id, code.NO_SUCH_FILE);
      return newHandle(id, { fixture, stats: 0 });
    }
    if (flags !== (READ | WRITE | CREAT | EXCL) || !(directories.has(path.posix.dirname(remotePath)) || uploads.comparisonDirectories.has(path.posix.dirname(remotePath)))
      || !path.posix.basename(remotePath).startsWith('.stackport-upload-') || lookup(remotePath)) {
      return channel.status(id, code.PERMISSION_DENIED);
    }
    const fixture = { data: Buffer.alloc(0), attrs: { ...file('').attrs, size: 0, mode: 0o100000 | attributes.mode }, behavior: uploads.behavior };
    uploads.behavior = '';
    uploads.files.set(remotePath, fixture);
    newHandle(id, { fixture, stats: 0, writable: true });
  });
  channel.on('FSTAT', (id, handle) => {
    const open = handles.get(handle.toString('hex'));
    if (!open?.fixture) return channel.status(id, code.FAILURE);
    const attrs = { ...open.fixture.attrs };
    if (open.fixture.changed && open.stats++ > 0) attrs.mtime++;
    channel.attrs(id, attrs);
  });
  channel.on('FSETSTAT', (id, handle, attrs) => {
    const opened = handles.get(handle.toString('hex'));
    if (!opened?.writable) return channel.status(id, code.PERMISSION_DENIED);
    opened.fixture.attrs.mode = 0o100000 | attrs.mode;
    opened.fixture.attrs.uid = attrs.uid;
    opened.fixture.attrs.gid = attrs.gid;
    channel.status(id, code.OK);
  });
  function applyPermissions(id, remotePath, attrs, method) {
    uploads.permissionRequests.push({ path: remotePath, method, mode: attrs.mode, uid: attrs.uid, gid: attrs.gid });
    const name = path.posix.basename(remotePath);
    if (name === '권한 거부.txt' || name === '소유자 거부.txt') return channel.status(id, code.PERMISSION_DENIED);
    if (name === '권한 미지원.txt') return channel.status(id, code.OP_UNSUPPORTED);
    if (name === '권한 미반영.txt') return channel.status(id, code.OK);
    const fixture = uploads.files.get(remotePath);
    const current = fixture?.attrs ?? (uploads.comparisonDirectories.has(remotePath) ? directoryAttrs(remotePath) : null);
    if (!current) return channel.status(id, code.NO_SUCH_FILE);
    if (attrs.mode !== undefined) current.mode = (current.mode & ~0o7777) | attrs.mode;
    if (attrs.uid !== undefined) current.uid = attrs.uid;
    if (attrs.gid !== undefined) current.gid = attrs.gid;
    if (!fixture) uploads.permissionDirectories.set(remotePath, current);
    channel.status(id, code.OK);
  }
  channel.on('SETSTAT', (id, remotePath, attrs) => applyPermissions(id, remotePath, attrs, 'setstat'));
  channel.on('EXTENDED', (id, extension, data) => {
    if (uploads.advertisePermissions && extension === lsetstat) {
      const end = 4 + data.readUInt32BE();
      const remotePath = data.toString('utf8', 4, end);
      const flags = data.readUInt32BE(end);
      if (flags === 4 && data.length === end + 8) return applyPermissions(id, remotePath, { mode: data.readUInt32BE(end + 4) }, 'lsetstat');
      if (flags === 2 && data.length === end + 12) {
        return applyPermissions(id, remotePath, { uid: data.readUInt32BE(end + 4), gid: data.readUInt32BE(end + 8) }, 'lsetstat');
      }
      return channel.status(id, code.BAD_MESSAGE);
    }
    if (!uploads.advertiseEdit || extension !== posixRename) return channel.status(id, code.OP_UNSUPPORTED);
    const firstLength = data.readUInt32BE();
    const secondOffset = 4 + firstLength;
    const from = data.toString('utf8', 4, secondOffset);
    const length = data.readUInt32BE(secondOffset);
    const to = data.toString('utf8', secondOffset + 4);
    if (secondOffset + 4 + length !== data.length || !path.posix.basename(from).startsWith('.stackport-upload-')
      || path.posix.dirname(from) !== path.posix.dirname(to) || !uploads.files.has(from) || !uploads.files.has(to)) {
      return channel.status(id, code.FAILURE);
    }
    uploads.files.set(to, uploads.files.get(from));
    uploads.files.delete(from);
    uploads.edits++;
    channel.status(id, code.OK);
  });
  channel.on('READ', (id, handle, offset, length) => {
    const open = handles.get(handle.toString('hex'));
    if (!open?.fixture) return channel.status(id, code.FAILURE);
    const { data, delay } = open.fixture;
    open.fixture.readOffsets?.push(offset);
    if (open.fixture.disconnectOnRead && offset >= (open.fixture.disconnectAfter ?? 0)) {
      const disconnect = open.fixture.disconnectOnRead;
      delete open.fixture.disconnectOnRead;
      disconnect();
      return;
    }
    if (offset >= data.length) return channel.status(id, code.EOF);
    const respond = () => {
      if (!channel.destroyed) channel.data(id, data.subarray(offset, offset + Math.min(length, 7000)));
    };
    if (delay) setTimeout(respond, delay);
    else respond();
  });
  channel.on('WRITE', (id, handle, offset, data) => {
    const open = handles.get(handle.toString('hex'));
    if (!open?.writable || open.fixture.data.length !== offset) return channel.status(id, code.FAILURE);
    const fixture = open.fixture;
    fixture.data = Buffer.concat([fixture.data, data]);
    fixture.attrs.size = fixture.data.length;
    if (offset === 0 && fixture.behavior === 'corrupt') fixture.data[0] ^= 0xff;
    const respond = () => { if (!channel.destroyed) channel.status(id, code.OK); };
    if (uploads.holdWrite) {
      const hold = uploads.holdWrite;
      uploads.holdWrite = null;
      hold(respond, channel);
      return;
    }
    if (fixture.behavior === 'slow') setTimeout(respond, 90);
    else respond();
  });
  channel.on('RENAME', (id, from, to) => {
    const fixture = uploads.files.get(from);
    const isFolder = directories.has(from);
    const parent = path.posix.dirname(from);
    const destination = path.posix.dirname(to);
    if (destination !== parent) uploads.moves++;
    if ((!fixture && !isFolder) || !(directories.has(destination) || uploads.comparisonDirectories.has(destination)) || to.startsWith(from + '/')) {
      return channel.status(id, code.FAILURE);
    }
    if (path.posix.basename(to) === '변경 금지.bin') return channel.status(id, code.PERMISSION_DENIED);
    if (fixture?.behavior === 'collision' || path.posix.basename(to) === '이름 변경 경쟁.bin' || (destination !== parent && uploads.moveCollision)) {
      uploads.files.set(to, { data: Buffer.from('keep'), attrs: { ...file('').attrs, size: 4 } });
    }
    if (lookup(to) || directories.has(to) || uploads.comparisonDirectories.has(to)) return channel.status(id, code.FAILURE);
    if (isFolder) {
      const entries = directories.get(parent);
      const index = entries.findIndex(item => item.filename === path.posix.basename(from));
      const [entry] = entries.splice(index, 1);
      entry.filename = entry.longname = path.posix.basename(to);
      directories.get(destination).push(entry);
    }
    for (const objects of [directories, uploads.files]) {
      for (const [name, value] of Array.from(objects)) {
        if (name !== from && !name.startsWith(from + '/')) continue;
        objects.set(to + name.slice(from.length), value);
        objects.delete(name);
      }
    }
    if (uploads.beforeRenameReply?.(to, channel, id)) return;
    channel.status(id, code.OK);
  });
  channel.on('REMOVE', (id, remotePath) => {
    const name = path.posix.basename(remotePath);
    if (!name.startsWith('.stackport-upload-')) uploads.deletions++;
    if (name === '삭제 금지.bin') return channel.status(id, code.PERMISSION_DENIED);
    if (name === '삭제 응답만.bin') return channel.status(id, code.OK);
    channel.status(id, uploads.files.delete(remotePath) ? code.OK : code.NO_SUCH_FILE);
  });
  channel.on('RMDIR', (id, remotePath) => {
    uploads.deletions++;
    const comparison = uploads.comparisonDirectories.has(remotePath);
    const entries = directories.get(remotePath) ?? uploads.comparisonDirectories.get(remotePath);
    if (!entries) return channel.status(id, code.NO_SUCH_FILE);
    if (path.posix.basename(remotePath) === '삭제 중 변경 폴더') {
      uploads.files.set(remotePath + '/.새 파일', { data: Buffer.from('keep'), attrs: { ...file('').attrs, size: 4 } });
    }
    if (entries.some(entry => entry.filename !== '.' && entry.filename !== '..')
      || Array.from(uploads.files.keys()).some(name => path.posix.dirname(name) === remotePath)
      || Array.from(uploads.comparisonDirectories.keys()).some(name => path.posix.dirname(name) === remotePath)) {
      return channel.status(id, code.FAILURE);
    }
    if (comparison) uploads.comparisonDirectories.delete(remotePath);
    else {
      directories.delete(remotePath);
      const parent = directories.get(path.posix.dirname(remotePath));
      parent.splice(parent.findIndex(entry => entry.filename === path.posix.basename(remotePath)), 1);
    }
    channel.status(id, code.OK);
  });
}

function makeHost() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const key = utils.parseKey(privateKey);
  return { privateKey, fingerprint: 'SHA256:' + createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, '') };
}

const challengeAccount = 'fixture-session-alias';
const challengeSecret = 'fixture-interactive-secret';
const challengeCode = request => 'fixture-once-' + request;
const challengeBanner = '테스트 서버입니다. <b>접속 안내</b>를 확인하세요.';
const authBanner = '승인된 사용자만 접속하세요. <b>서버 공지</b>\r\n테스트 환경입니다.';

function promptForInteractiveSession(context, stats) {
  const request = stats.interactiveRequests;
  const reject = () => context.reject(['keyboard-interactive']);
  context.prompt([], '접속 안내', challengeBanner, acknowledgement => {
    if (acknowledgement instanceof Error) return;
    if (acknowledgement.length) return reject();
    context.prompt([{ prompt: '계정 별칭: ', echo: true }, { prompt: '인증 암호: ', echo: false }],
      '계정 확인', '계정 별칭과 인증 암호를 입력하세요.', responses => {
        if (responses instanceof Error) return;
        stats.interactiveAnswers++;
        if (responses.length !== 2 || responses[0] !== challengeAccount || responses[1] !== challengeSecret) return reject();
        context.prompt([{ prompt: '확인 코드: ', echo: false }], '추가 인증', '이번 연결의 확인 코드를 입력하세요.', codes => {
          if (codes instanceof Error) return;
          stats.interactiveAnswers++;
          if (codes.length !== 1 || codes[0] !== challengeCode(request)) return reject();
          context.accept();
        });
      });
  });
}

async function startHost(host, identity, port = 0, terminal = false, banner, next) {
  const clients = new Set();
  const stats = { passwords: 0, signatures: 0, subsystem: 0, ptys: [], windowChanges: [], rejectPty: false, rejectSftp: false, dropSftp: false,
    sharedSftpFailure: '', sharedSftpFailures: 0,
    interactiveMode: '', requireSecondAfter: '', interactiveRequests: 0, interactiveAnswers: 0, transports: 0 };
  const uploads = { files: new Map(), behavior: '', aliases: new Map(), unavailableDirectories: new Set(), comparisonDirectories: new Map(), moves: 0, moveCollision: false,
    openDirectories: 0, deletions: 0, edits: 0, editRace: null, advertiseEdit: true, advertisePermissions: true,
    permissionDirectories: new Map(), permissionRequests: [] };
  const server = new Server({ hostKeys: [host.privateKey], banner }, client => {
    stats.transports++;
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    let partial = false;
    function acceptFirst(context) {
      if (!stats.requireSecondAfter) return context.accept();
      partial = true;
      return context.reject(['keyboard-interactive'], true);
    }
    client.on('authentication', context => {
      if (context.username !== 'stackport') return context.reject(['password', 'publickey']);
      if (stats.requireSecondAfter) {
        if (context.method === 'keyboard-interactive') {
          const request = ++stats.interactiveRequests;
          if (!partial) return context.reject([stats.requireSecondAfter]);
          partial = false;
          return context.prompt([{ prompt: '확인 코드: ', echo: false }], '추가 인증', '일회용 코드를 입력하세요.', answers => {
            if (answers instanceof Error) return;
            stats.interactiveAnswers++;
            if (answers.length === 1 && answers[0] === challengeCode(request)) context.accept();
            else context.reject(['keyboard-interactive']);
          });
        }
        if (partial || context.method !== stats.requireSecondAfter) return context.reject([stats.requireSecondAfter]);
      }
      if (stats.interactiveMode) {
        if (stats.interactiveMode === 'explicit' && context.method === 'password') stats.passwords++;
        if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive']);
        stats.interactiveRequests++;
        if (stats.interactiveMode === 'explicit') return promptForInteractiveSession(context, stats);
        return context.prompt([], acknowledgement => {
          if (acknowledgement instanceof Error) return;
          const prompts = [{ prompt: 'Password: ', echo: false }];
          if (stats.interactiveMode === 'mfa') prompts.push({ prompt: 'Verification code: ', echo: false });
          context.prompt(prompts, responses => {
            if (responses instanceof Error) return;
            stats.interactiveAnswers++;
            if (responses.length === 1 && responses[0] === password) context.accept();
            else context.reject(['keyboard-interactive']);
          });
        });
      }
      if (context.method === 'password') {
        stats.passwords++;
        if (stats.rejectNextPassword) {
          stats.rejectNextPassword = false;
          return context.reject(['password', 'publickey']);
        }
        if (context.password === password) return acceptFirst(context);
      }
      if (context.method === 'publickey' && context.key.data.equals(identity.getPublicSSH())) {
        if (!context.signature) return context.accept();
        if (identity.verify(context.blob, context.signature, context.hashAlgo) === true) {
          stats.signatures++;
          return acceptFirst(context);
        }
      }
      // Advertise the same next method on rejection, but without the partial-success bit.
      context.reject(stats.requireSecondAfter ? ['keyboard-interactive'] : ['password', 'publickey']);
    });
    if (next) forwardJump(client, next, stats);
    let openedSession = false;
    let openedShell = false;
    client.on('ready', () => client.on('session', (accept, reject) => {
      if (stats.singleSession && openedSession) {
        stats.channelRejections = (stats.channelRejections ?? 0) + 1;
        if (stats.rejectReconnect) {
          stats.rejectReconnect = false;
          stats.rejectNextPassword = true;
        }
        stats.onChannelRejection?.();
        return reject();
      }
      openedSession = true;
      const session = accept();
      session.once('close', () => { openedSession = false; });
      session.on('pty', (acceptPty, rejectPty, size) => {
        stats.ptys.push(size);
        if (stats.rejectPty) rejectPty();
        else acceptPty();
      });
      session.on('window-change', (acceptResize, _reject, size) => {
        stats.windowChanges.push(size);
        acceptResize?.();
      });
      session.on('exec', (acceptExec, rejectExec, info) => {
        if (stats.onExec) stats.onExec(acceptExec, rejectExec, info, client);
        else rejectExec?.();
      });
      session.on('shell', acceptShell => {
        const stream = acceptShell();
        openedShell = true;
        session.once('close', () => { openedShell = false; });
        if (terminal) {
          stream.write('ROUTED_SHELL_READY\r\n');
          let input = '';
          stream.on('data', buffer => {
            input += buffer.toString('ascii');
            if (input.includes('route-check\r')) {
              stream.write('경유 터미널 응답\r\n');
              input = '';
            } else if (input.includes('route-exit\r')) {
              stream.exit(37);
              stream.end();
            }
          });
          return;
        }
        stats.onLinkedShell?.(stream, client);
        stream.write('SFTP_FOLLOW_SHELL_READY\r\n');
        stream.on('data', buffer => {
          for (const value of buffer.toString('utf8')) {
            if (value !== '\r' && value !== '\n') continue;
            stream.write(`\x1b]7;file://fixture/home/stackport/${encodeURIComponent('문서')}\x07`);
            stream.write('SFTP_FOLLOW_PATH_REPORTED\r\n');
          }
        });
      });
      session.on('sftp', (acceptSftp, rejectSftp) => {
        stats.subsystem++;
        const sharedFailure = openedShell ? stats.sharedSftpFailure : '';
        if (sharedFailure) stats.sharedSftpFailures++;
        const outgoing = session._chanInfo.outgoing;
        client._protocol.channelWindowAdjust(outgoing.id, 64 * 1024);
        if (stats.stallSftp) {
          session.once('close', () => { stats.stalledSftpClosed = true; });
          return;
        }
        if (stats.rejectSftp || sharedFailure === 'reject') return rejectSftp();
        const diagnostic = Buffer.from('SFTP server startup notice\n');
        outgoing.window -= diagnostic.length;
        client._protocol.channelExtData(outgoing.id, diagnostic, 1);
        const channel = acceptSftp();
        if (stats.dropSftp || sharedFailure === 'drop') return channel.end();
        sftpChannel(channel, uploads);
      });
    }));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  let closing;
  return {
    port: server.address().port,
    clients,
    stats,
    uploads,
    async reopen() {
      assert.ok(closing, 'Stop the fixture before rebinding its port.');
      await closing;
      server.listen(this.port, '127.0.0.1');
      await once(server, 'listening');
      closing = undefined;
    },
    close() {
      if (closing) return closing;
      closing = once(server, 'close');
      for (const client of clients) client.end();
      server.close();
      return closing;
    },
  };
}

function forwardJump(client, next, stats) {
  client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
    if (stats.denied || info.destIP !== next.host || info.destPort !== next.port) return reject();
    const socket = net.connect(stats.forwardPort ?? next.port, '127.0.0.1');
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      const channel = accept();
      stats.forwards = (stats.forwards ?? 0) + 1;
      channel.on('error', () => socket.destroy());
      socket.on('error', () => channel.destroy());
      channel.once('close', () => socket.destroy());
      socket.once('close', () => channel.destroy());
      socket.pipe(channel).pipe(socket);
    });
  }));
}

async function startJump(host, jumpPassword, next) {
  const clients = new Set();
  const stats = { attempts: 0, forwards: 0, denied: false };
  const server = new Server({ hostKeys: [host.privateKey] }, client => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    let partial = false;
    client.on('authentication', context => {
      if (context.method === 'password') stats.attempts++;
      if (stats.interactive || partial) {
        if (context.username !== 'stackport' || context.method !== 'keyboard-interactive') {
          return context.reject(['keyboard-interactive']);
        }
        return context.prompt([{ prompt: '경유 인증 코드', echo: false }], answers => {
          if (answers instanceof Error) return;
          if (answers.length === 1 && answers[0] === (partial ? stats.secondCode : jumpPassword)) context.accept();
          else context.reject(['keyboard-interactive']);
        });
      }
      if (context.username !== 'stackport' || context.method !== 'password' || context.password !== jumpPassword) {
        return context.reject(['password']);
      }
      if (!stats.secondCode) return context.accept();
      partial = true;
      context.reject(['keyboard-interactive'], true);
    });
    forwardJump(client, next, stats);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port, stats, clients,
    async close() {
      const closed = once(server, 'close');
      for (const client of clients) client.end();
      server.close();
      await closed;
    },
  };
}

async function verifyRoutedSftp(page, command, identity) {
  const finalHost = makeHost();
  const firstHost = makeHost();
  const secondHost = makeHost();
  const destinationHost = 'fixture-sftp.invalid';
  const secondName = 'fixture-jump.invalid';
  const target = await startHost(finalHost, identity, 0, true);
  const second = await startJump(secondHost, 'fixture-second', { host: destinationHost, port: target.port });
  const first = await startJump(firstHost, 'fixture-first', { host: secondName, port: second.port });
  const withVault = process.env.STACKPORT_SFTP_ROUTE_CREDENTIALS === '1';
  const resumeFiles = process.env.STACKPORT_SFTP_RESUME_ONLY === '1';
  const credentialProfiles = [];
  try {
    const project = await command('create_project', { name: '경유 연결 검증' });
    const create = (name, host, port, environment) => command('create_ssh_profile', {
      projectId: project.id, input: { name, host, port, username: 'stackport', environment },
    });
    const profile = await create('경유 대상', destinationHost, target.port, 'DEV');
    const firstProfile = await create('첫 경유 서버', '127.0.0.1', first.port, 'DEV');
    const secondProfile = await create('둘째 경유 서버', secondName, second.port, 'PROD');
    const resumeProfile = resumeFiles || process.env.STACKPORT_SSH_RESUME_ONLY === '1'
      ? await create('직접 복원 서버', '127.0.0.1', target.port, 'PROD') : null;
    const alternate = resumeFiles ? await command('create_project', { name: '다른 파일 프로젝트' }) : null;
    if (withVault) credentialProfiles.push(firstProfile, secondProfile, profile);
    const review = item => command('ssh_credential_review', { profileId: item.id, revision: item.revision });
    const authentication = { kind: 'password', password };
    const hops = [firstProfile, secondProfile].map(profile => ({ profile, authentication }));
    await assert.rejects(command('open_routed_sftp', { profile, confirmation: '', authentication, hops }), /경유 2.*PROD/);
    await assert.rejects(command('open_routed_sftp', { profile, confirmation: 'PROD', authentication, hops: [hops[0], hops[0]] }), /한 번씩/);
    assert.equal(first.stats.attempts, 0);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption({ label: '경유 연결 검증' });
    await page.getByRole('button', { name: '파일 탐색', exact: true }).click();
    await page.getByRole('combobox', { name: 'SSH 연결 선택' }).selectOption(profile.id);
    await page.getByRole('button', { name: '경유 서버 사용', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'SSH 경유로 SFTP 연결', exact: true });
    const add = dialog.getByRole('button', { name: '경유 서버 추가', exact: true });
    await add.click();
    await dialog.getByLabel('경유 1 서버').selectOption(firstProfile.id);
    await add.click();
    await dialog.getByLabel('경유 2 서버').selectOption(secondProfile.id);
    await dialog.getByRole('group', { name: '경유 1', exact: true }).getByLabel('SSH 암호', { exact: true }).fill('fixture-first');
    const secondSecret = dialog.getByRole('group', { name: '경유 2', exact: true }).getByLabel('SSH 암호', { exact: true });
    await secondSecret.fill('fixture-second');
    await dialog.getByRole('group', { name: '대상 · 경유 대상', exact: true }).getByLabel('SSH 암호', { exact: true }).fill(password);
    await dialog.getByLabel('운영 환경 확인').fill('PROD');
    const open = dialog.getByRole('button', { name: 'SFTP 연결', exact: true });
    const remember = stage => dialog.getByRole('group', { name: stage, exact: true }).getByLabel('연결 성공 후 Windows에 암호 저장');
    async function trust(stage, host, stats) {
      await open.click();
      await dialog.getByText(stage, { exact: true }).waitFor();
      await dialog.getByText(host.fingerprint, { exact: true }).waitFor();
      assert.equal(stats(), 0, `${stage} received no credentials before key verification`);
      await dialog.getByLabel('별도로 받은 지문과 일치합니다').check();
      await dialog.getByRole('button', { name: '확인한 키 신뢰', exact: true }).click();
      await open.waitFor();
    }
    await trust('경유 1 · 첫 경유 서버의 서버 지문 확인', firstHost, () => first.stats.attempts);
    if (withVault) await remember('경유 1').check();
    first.stats.denied = true;
    await open.click();
    await dialog.getByRole('alert').getByText(/경유 2.*이전 경유 서버/).waitFor();
    if (withVault) assert.equal((await review(firstProfile)).stored, false);
    first.stats.denied = false;
    await trust('경유 2 · 둘째 경유 서버의 서버 지문 확인', secondHost, () => second.stats.attempts);
    if (withVault) await remember('경유 2').check();
    await secondSecret.fill('fixture-wrong');
    await open.click();
    await dialog.getByRole('alert').getByText(/경유 2.*인증을 거부/).waitFor();
    if (withVault) assert.equal((await review(secondProfile)).stored, false);
    await secondSecret.fill('fixture-second');
    await trust('대상 · 경유 대상의 서버 지문 확인', finalHost, () => target.stats.passwords);
    if (withVault) await remember('대상 · 경유 대상').check();
    assert.equal(target.stats.subsystem, 0);
    if (!withVault && process.env.STACKPORT_SFTP_ROUTE_ONLY === '1') {
      assert.equal((await command('diagnostic_journal')).entries.length, 0);
      target.stats.rejectSftp = true;
      try {
        await open.click();
        await dialog.getByRole('alert').getByText('SFTP_SUBSYSTEM_FAILED', { exact: true }).waitFor();
        await dialog.getByText(/대상 · 경유 대상.*서브시스템 요청을 거부/).waitFor();
        const { entries: [entry] } = await command('diagnostic_journal');
        assert.equal(entry.component, '경유 SFTP');
        assert.doesNotMatch(JSON.stringify(entry), /경유 대상|경유 서버|fixture-first|fixture-second|fixture-sftp-password/);
        await dialog.getByRole('button', { name: '진단 기록 보기', exact: true }).click();
        const journal = page.getByRole('dialog', { name: '진단 기록', exact: true });
        await journal.getByText(entry.id, { exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await journal.waitFor({ state: 'detached' });
        await verifyHopsClosed(first, second);
        assert.equal(target.stats.subsystem, 1, 'Opening the failure record must not start a second subsystem.');
      } finally { target.stats.rejectSftp = false; }
    }
    const subsystemsBeforeOpen = target.stats.subsystem;
    await open.click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('region', { name: '원격 파일', exact: true }).getByText('대시보드.txt', { exact: true }).waitFor();
    await page.getByText('경유 첫 경유 서버 → 둘째 경유 서버', { exact: true }).waitFor();
    if (process.env.STACKPORT_SFTP_ROUTE_RECOVERY_ONLY === '1') {
      await verifyRoutedQueueRecovery(page, target);
      return;
    }
    if (resumeFiles) {
      await verifySftpResume(page, command, project, alternate, profile, resumeProfile, firstProfile, secondProfile, first, second, target);
      return;
    }
    if (withVault) {
      const fingerprints = [firstHost.fingerprint, secondHost.fingerprint, finalHost.fingerprint];
      for (const [index, item] of credentialProfiles.entries()) {
        assert.deepEqual(await review(item), { fingerprint: fingerprints[index], supported: true, stored: true, usable: true });
      }
      const passwordsBefore = [first.stats.attempts, second.stats.attempts, target.stats.passwords];
      const savedHops = [firstProfile, secondProfile].map((profile, index) => ({
        profile, passwordChoice: { mode: 'saved', fingerprint: fingerprints[index] },
      }));
      const targetChoice = { mode: 'saved', fingerprint: finalHost.fingerprint };
      await assert.rejects(command('open_routed_sftp', {
        profile, confirmation: '', passwordChoice: targetChoice, hops: savedHops,
      }), /경유 2.*PROD/);
      await assert.rejects(command('open_routed_sftp', {
        profile, confirmation: 'PROD', passwordChoice: targetChoice,
        hops: [savedHops[0], { profile: secondProfile, passwordChoice: { mode: 'saved', fingerprint: firstHost.fingerprint } }],
      }), /경유 2.*호스트 키/);
      assert.deepEqual([first.stats.attempts, second.stats.attempts, target.stats.passwords], passwordsBefore);
    }
    assert.equal(target.stats.subsystem, subsystemsBeforeOpen + 1);
    assert.ok(first.stats.forwards >= 3 && second.stats.forwards >= 2);
    await page.getByRole('button', { name: 'SFTP 연결 끊기' }).click();
    await page.getByRole('button', { name: '경유 서버 사용', exact: true }).waitFor();
    await verifyHopsClosed(first, second);
    if (process.env.STACKPORT_SFTP_ROUTE_ONLY === '1') {
      // First verify independent interactive prompts around a password-only middle hop.
      // Then require both the middle hop and the final server to add a second factor.
      for (const combined of withVault ? [true] : [false, true]) {
        first.stats.interactive = true;
        second.stats.secondCode = combined ? 'fixture-second-once' : '';
        target.stats.interactiveMode = combined ? '' : 'password';
        target.stats.requireSecondAfter = combined ? 'password' : '';
        const before = first.stats.attempts;
        const middleAttempts = second.stats.attempts;
        const logins = target.stats.passwords;
        const replies = target.stats.interactiveAnswers;
        await page.getByRole('button', { name: '경유 서버 사용', exact: true }).click();
        await add.click();
        await dialog.getByLabel('경유 1 서버').selectOption(firstProfile.id);
        await add.click();
        await dialog.getByLabel('경유 2 서버').selectOption(secondProfile.id);
        const group = name => dialog.getByRole('group', { name, exact: true });
        await group('경유 1').getByLabel('인증 방식').selectOption('keyboard_interactive');
        if (combined) {
          for (const [stage, value] of [['경유 2', 'fixture-second'], ['대상 · 경유 대상', password]]) {
            await group(stage).getByLabel('인증 방식').selectOption('password_interactive');
            if (withVault) await group(stage).getByLabel('저장한 암호 사용').check();
            else await group(stage).getByLabel('SSH 암호', { exact: true }).fill(value);
          }
        } else {
          await group('대상 · 경유 대상').getByLabel('인증 방식').selectOption('keyboard_interactive');
          await secondSecret.fill('fixture-second');
        }
        await dialog.getByLabel('운영 환경 확인').fill('PROD');
        await open.click();
        const prompt = page.getByRole('dialog', { name: 'SSH 대화형 인증', exact: true });
        async function answer(stage, endpoint, label, value) {
          await prompt.getByText(stage, { exact: true }).waitFor();
          await prompt.getByText(`stackport@${endpoint.host}:${endpoint.port}`, { exact: true }).waitFor();
          const input = prompt.getByLabel(label, { exact: true });
          assert.equal(await input.inputValue(), '');
          await input.fill(value);
          await prompt.getByRole('button', { name: '응답 보내기' }).click();
        }
        await answer('경유 1', firstProfile, '경유 인증 코드', 'fixture-first');
        if (combined) {
          await answer('경유 2', secondProfile, '경유 인증 코드', second.stats.secondCode);
          await answer('대상 서버', profile, '확인 코드:', challengeCode(replies + 1));
        } else await answer('대상 서버', profile, 'Password:', password);
        await dialog.waitFor({ state: 'detached' });
        await page.getByRole('region', { name: '원격 파일', exact: true }).getByText('대시보드.txt', { exact: true }).waitFor();
        assert.equal(first.stats.attempts, before);
        assert.equal(second.stats.attempts, middleAttempts + 1);
        assert.equal(target.stats.passwords, logins + (combined ? 1 : 0));
        assert.equal(target.stats.interactiveAnswers, replies + 1);
        await page.getByRole('button', { name: 'SFTP 연결 끊기' }).click();
        await verifyHopsClosed(first, second);
      }
      first.stats.interactive = false;
      second.stats.secondCode = '';
      target.stats.interactiveMode = '';
      target.stats.requireSecondAfter = '';
    }
    await verifyRoutedTerminal(page, command, profile, firstProfile, secondProfile, first, second, target, withVault, identity, resumeProfile);
  } finally {
    await Promise.all([
      first.close(), second.close(), target.close(),
      ...credentialProfiles.map(item => command('forget_ssh_password', { profileId: item.id, revision: item.revision })),
    ]);
  }
}

async function verifyHopsClosed(first, second) {
  for (let attempt = 0; (first.clients.size || second.clients.size) && attempt < 50; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(first.clients.size + second.clients.size, 0, 'All SSH hop connections closed');
}

async function verifySftpResume(page, command, project, alternate, profile, direct, firstProfile, secondProfile, first, second, target) {
  const remote = current => current.getByRole('region', { name: '원격 파일', exact: true });
  const pending = current => current.getByRole('region', { name: '복원된 SFTP 연결', exact: true });
  const reopen = current => pending(current).getByRole('button', { name: 'SFTP 다시 연결', exact: true });
  const counts = () => [first.stats.attempts, second.stats.attempts, target.stats.passwords, target.stats.subsystem];
  const connect = current => current.getByRole('button', { name: 'SFTP 연결', exact: true });
  const selection = (item, hop_ids) => ({ project_id: item.project_id, profile_id: item.id, name: item.name, hop_ids });
  async function waitForSaved(invoke, expected, projectId) {
    let state;
    for (let attempt = 0; attempt < 50; attempt++) {
      state = (await invoke('get_workspace_resume')).state;
      if (isDeepStrictEqual(state?.sftp_selection, expected) && (!projectId || state.project_id === projectId)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(state?.sftp_selection, expected);
    if (projectId) assert.equal(state?.project_id, projectId);
  }
  async function closeApp(current, pid) {
    const closed = current.waitForEvent('close');
    requestClose(pid);
    await closed;
  }
  async function fillDirect(current) {
    const secret = current.getByLabel('SSH 암호', { exact: true });
    assert.equal(await secret.inputValue(), '');
    const prod = current.getByLabel('운영 환경 확인', { exact: true });
    assert.equal(await prod.inputValue(), '');
    await secret.fill(password);
    await prod.fill('PROD');
    await connect(current).click();
  }
  await page.getByLabel('프로젝트', { exact: true }).selectOption(alternate.id);
  await page.getByRole('button', { name: '데이터베이스', exact: true }).click();
  await waitForSaved(command, selection(profile, [firstProfile.id, secondProfile.id]), alternate.id);
  await closeApp(page, process.env.STACKPORT_TEST_WINDOW_PID);
  await verifyHopsClosed(first, second);

  const routedBefore = counts();
  await withSecondDesktopInstance(root, async (invoke, restored, pid) => {
    const projects = restored.getByLabel('프로젝트', { exact: true });
    await projects.locator('option:checked').filter({ hasText: alternate.name }).waitFor({ state: 'attached' });
    assert.equal(await projects.inputValue(), alternate.id);
    await restored.getByRole('button', { name: '파일 탐색', exact: true }).click();
    await pending(restored).getByText(project.name, { exact: true }).waitFor();
    await pending(restored).getByText(profile.name, { exact: true }).waitFor();
    await reopen(restored).click();
    const route = restored.getByRole('dialog', { name: 'SSH 경유로 SFTP 연결', exact: true });
    await route.getByRole('group', { name: '경유 1', exact: true }).getByText(new RegExp(firstProfile.name)).waitFor();
    await route.getByRole('group', { name: '경유 2', exact: true }).getByText(new RegExp(secondProfile.name)).waitFor();
    assert.deepEqual(counts(), routedBefore);
    for (const [stage, value] of [['경유 1', 'fixture-first'], ['경유 2', 'fixture-second'], [`대상 · ${profile.name}`, password]]) {
      const secret = route.getByRole('group', { name: stage, exact: true }).getByLabel('SSH 암호', { exact: true });
      assert.equal(await secret.inputValue(), '');
      await secret.fill(value);
    }
    assert.equal(await route.getByLabel('운영 환경 확인').inputValue(), '');
    await route.getByLabel('운영 환경 확인').fill('PROD');
    await connect(route).click();
    await remote(restored).getByText('대시보드.txt', { exact: true }).waitFor();
    await restored.getByText('경유 첫 경유 서버 → 둘째 경유 서버', { exact: true }).waitFor();
    await restored.getByRole('button', { name: 'SFTP 연결 끊기', exact: true }).click();
    await waitForSaved(invoke, null);

    await projects.selectOption(project.id);
    await restored.getByRole('combobox', { name: 'SSH 연결 선택' }).selectOption(direct.id);
    await restored.getByRole('button', { name: 'SSH 호스트 키 확인', exact: true }).click();
    await restored.getByLabel('별도로 받은 지문과 일치합니다').check();
    await restored.getByRole('button', { name: '확인한 키 신뢰', exact: true }).click();
    await fillDirect(restored);
    await remote(restored).getByText('대시보드.txt', { exact: true }).waitFor();
    await waitForSaved(invoke, selection(direct, []));
    await closeApp(restored, pid);
  });

  const directBefore = counts();
  await withSecondDesktopInstance(root, async (invoke, restored) => {
    await pending(restored).getByText(direct.name, { exact: true }).waitFor();
    await reopen(restored).click();
    const dialog = restored.getByRole('dialog', { name: 'SFTP 다시 연결', exact: true });
    await dialog.waitFor();
    assert.deepEqual(counts(), directBefore);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await reopen(restored).click();
    await dialog.getByRole('button', { name: 'SSH 호스트 키 확인', exact: true }).click();
    await fillDirect(dialog);
    await remote(restored).getByText('대시보드.txt', { exact: true }).waitFor();
    assert.deepEqual(counts(), [directBefore[0], directBefore[1], directBefore[2] + 1, directBefore[3] + 1]);
    await restored.getByRole('button', { name: `SSH ${direct.name} 연결`, exact: true }).click();
    const ssh = restored.getByRole('dialog', { name: 'SSH 연결', exact: true });
    await ssh.getByRole('button', { name: '지문 확인', exact: true }).click();
    await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await ssh.getByRole('button', { name: '연결', exact: true }).click();
    const shared = restored.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true });
    await shared.waitFor();
    restored.once('dialog', confirmation => confirmation.accept());
    await restored.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
    await shared.waitFor({ state: 'detached' });
    await restored.getByRole('button', { name: 'SFTP 연결 끊기', exact: true }).click();
    await waitForSaved(invoke, null);
  });
}

async function verifyRoutedTerminal(page, command, profile, firstProfile, secondProfile, first, second, target, withVault, identity, resumeProfile) {
  const authentication = { kind: 'password', password };
  const hops = [firstProfile, secondProfile].map(profile => ({ profile, authentication }));
  await assert.rejects(command('open_routed_ssh_terminal', { profile, authentication, hops, confirmation: '', rows: 24, cols: 80 }), /경유 2.*PROD/);
  await page.getByRole('button', { name: 'SSH 경유 대상 연결', exact: true }).click();
  await page.getByRole('dialog', { name: 'SSH 연결', exact: true }).getByRole('button', { name: '경유 서버 사용', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '경유 서버로 SSH 터미널 연결', exact: true });
  const add = dialog.getByRole('button', { name: '경유 서버 추가', exact: true });
  await add.click();
  await dialog.getByLabel('경유 1 서버').selectOption(firstProfile.id);
  await add.click();
  await dialog.getByLabel('경유 2 서버').selectOption(secondProfile.id);
  const secret = stage => dialog.getByRole('group', { name: stage, exact: true }).getByLabel('SSH 암호', { exact: true });
  const open = dialog.getByRole('button', { name: 'SSH 터미널 연결', exact: true });
  async function fillCredentials() {
    await secret('경유 1').fill('fixture-first');
    await secret('경유 2').fill('fixture-second');
    await secret('대상 · 경유 대상').fill(password);
    await dialog.getByLabel('운영 환경 확인').fill('PROD');
  }
  await fillCredentials();
  target.stats.rejectPty = true;
  await open.click();
  await dialog.getByRole('alert').getByText(/대상.*원격 터미널 요청을 거부/).waitFor();
  await verifyHopsClosed(first, second);
  target.stats.rejectPty = false;
  const loginCount = target.stats.passwords;
  const subsystemCount = target.stats.subsystem;
  await open.click();
  await dialog.waitFor({ state: 'detached' });
  const rows = page.locator('[role=tabpanel]:visible .xterm-rows');
  const input = page.locator('[role=tabpanel]:visible .xterm-helper-textarea');
  await rows.getByText('ROUTED_SHELL_READY', { exact: true }).waitFor();
  if (resumeProfile) {
    await verifySshResume(page, command, profile, firstProfile, secondProfile, first, second, target, resumeProfile);
    return;
  }
  const tabName = await page.getByRole('tab', { name: /^SSH \d+ · stackport@fixture-sftp\.invalid:\d+$/ }).getAttribute('aria-label');
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  await workspace.getByText('경유 첫 경유 서버 → 둘째 경유 서버', { exact: true }).waitFor();
  await workspace.getByRole('region', { name: '원격 파일', exact: true }).getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(target.stats.passwords, loginCount + 1);
  assert.equal(target.stats.subsystem, subsystemCount + 1);
  assert.equal(target.stats.ptys.at(-1).term, 'xterm-256color');
  assert.equal(target.stats.ptys.at(-1).rows, 24);
  assert.equal(target.stats.ptys.at(-1).cols, 80);
  await input.focus();
  await page.keyboard.type('route-check');
  await page.keyboard.press('Enter');
  await rows.getByText('경유 터미널 응답', { exact: true }).waitFor();
  const initialCount = target.stats.windowChanges.length;
  await page.setViewportSize({ width: 1140, height: 820 });
  for (let attempt = 0; target.stats.windowChanges.length === initialCount && attempt < 25; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(target.stats.windowChanges.length > initialCount, 'WebView resizing reaches the routed PTY');
  assert.ok(target.stats.windowChanges.at(-1).cols > 0);
  await input.focus();
  await page.keyboard.type('route-exit');
  await page.keyboard.press('Enter');
  await page.getByRole('status').getByText('셸이 종료되었습니다. 종료 코드: 37', { exact: true }).waitFor();
  await verifyHopsClosed(first, second);
  const closeTab = () => {
    page.once('dialog', confirm => confirm.accept());
    return page.getByRole('button', { name: /^SSH \d+ · stackport@fixture-sftp\.invalid:\d+ 터미널 닫기$/ }).click();
  };
  await closeTab();
  await page.getByRole('tab', { name: tabName, exact: true }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '최근 닫은 탭', exact: true }).click();
  await page.getByRole('dialog', { name: '터미널 탭 관리', exact: true }).getByRole('button', { name: `${tabName} 다시 열기`, exact: true }).click();
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('경유 1 서버').inputValue(), firstProfile.id);
  assert.equal(await dialog.getByLabel('경유 2 서버').inputValue(), secondProfile.id);
  assert.equal(await secret('경유 1').inputValue(), '');
  assert.equal(await secret('대상 · 경유 대상').inputValue(), '');
  assert.equal(await dialog.getByLabel('운영 환경 확인').inputValue(), '');
  if (withVault) {
    for (const stage of ['경유 1', '경유 2', '대상 · 경유 대상']) {
      await dialog.getByRole('group', { name: stage, exact: true }).getByLabel('저장한 암호 사용').check();
      assert.equal(await secret(stage).count(), 0);
    }
    await dialog.getByLabel('운영 환경 확인').fill('PROD');
  } else await fillCredentials();
  await open.click();
  await rows.getByText('ROUTED_SHELL_READY', { exact: true }).waitFor();
  const reopenedName = await page.getByRole('tab', { selected: true }).getAttribute('aria-label');
  await closeTab();
  await page.getByRole('tab', { name: reopenedName, exact: true }).waitFor({ state: 'detached' });
  await verifyHopsClosed(first, second);

  target.stats.sharedSftpFailure = 'reject';
  async function reopenWithFiles(name) {
    await page.getByRole('button', { name: '최근 닫은 탭', exact: true }).click();
    await page.getByRole('dialog', { name: '터미널 탭 관리', exact: true }).getByRole('button', { name: `${name} 다시 열기`, exact: true }).click();
    await fillCredentials();
    await open.click();
    await rows.getByText('ROUTED_SHELL_READY', { exact: true }).waitFor();
    return page.getByRole('tab', { selected: true }).getAttribute('aria-label');
  }
  const beforeFallback = [first.stats.attempts, second.stats.attempts, target.stats.passwords];
  const linkedName = await reopenWithFiles(reopenedName);
  await workspace.getByText('터미널과 별도 연결', { exact: true }).waitFor();
  await workspace.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.deepEqual([first.stats.attempts, second.stats.attempts, target.stats.passwords],
    [beforeFallback[0] + 1, beforeFallback[1] + 1, beforeFallback[2] + 2]);
  assert.equal(target.stats.sharedSftpFailures, 1);
  await closeTab();
  await verifyHopsClosed(first, second);
  assert.equal(target.clients.size, 0);

  const replacement = await startHost(makeHost(), identity);
  const logins = target.stats.passwords;
  try {
    target.stats.sharedSftpFailure = '';
    target.stats.singleSession = true;
    target.stats.onChannelRejection = () => { second.stats.forwardPort = replacement.port; };
    await reopenWithFiles(linkedName);
    await workspace.getByRole('alert').getByText(/별도 SFTP 연결에 실패했습니다.*호스트 키 검증/).waitFor();
    await workspace.getByRole('button', { name: '별도 SFTP 연결', exact: true }).waitFor();
    assert.equal(target.stats.passwords, logins + 1);
    assert.equal(replacement.stats.passwords, 0, 'A replacement host key must be rejected before password authentication.');
    assert.equal(replacement.stats.subsystem, 0);
    await closeTab();
    await verifyHopsClosed(first, second);
  } finally {
    delete target.stats.onChannelRejection;
    delete second.stats.forwardPort;
    await replacement.close();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function verifySshResume(page, command, profile, firstProfile, secondProfile, first, second, target, direct) {
  const titles = current => current.getByRole('tablist', { name: '터미널 목록', exact: true });
  const shell = current => current.locator('[role=tabpanel]:visible .xterm-rows');
  const sshDialog = current => current.getByRole('dialog', { name: 'SSH 연결', exact: true });
  const prepareDirect = async current => {
    const ssh = sshDialog(current);
    await ssh.getByLabel('SSH 인증 방식').selectOption('profile_password');
    await ssh.getByRole('button', { name: '지문 확인', exact: true }).click();
    return ssh;
  };
  async function finishDirect(ssh) {
    const secret = ssh.getByLabel('SSH 암호', { exact: true });
    assert.equal(await secret.inputValue(), '');
    assert.equal(await ssh.getByLabel('운영 환경 확인: PROD 입력').inputValue(), '');
    await secret.fill(password);
    const connect = ssh.getByRole('button', { name: '연결', exact: true });
    assert.equal(await connect.isDisabled(), true);
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await connect.click();
  }

  await titles(page).getByRole('tab', { selected: true }).press('Shift+F10');
  const manager = page.getByRole('dialog', { name: '터미널 탭 관리', exact: true });
  await manager.getByRole('button', { name: '탭 고정', exact: true }).click();
  await manager.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByRole('button', { name: `SSH ${direct.name} 연결`, exact: true }).click();
  await sshDialog(page).getByLabel('파일 탐색 함께 열기').uncheck();
  const directSsh = await prepareDirect(page);
  await directSsh.getByRole('radio').first().check();
  await directSsh.getByRole('button', { name: '지문을 확인하고 신뢰', exact: true }).click();
  await finishDirect(directSsh);
  await directSsh.waitFor({ state: 'detached' });
  await shell(page).getByText('ROUTED_SHELL_READY', { exact: true }).waitFor();

  let stored;
  for (let attempt = 0; attempt < 50; attempt++) {
    stored = (await command('get_workspace_resume')).state?.terminal_selection;
    if (stored?.tabs.length === 2) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(stored, { active_number: 2, tabs: [
    { number: 1, pinned: true, launch: { kind: 'ssh', project_id: profile.project_id, profile_id: profile.id,
      name: profile.name, hop_ids: [firstProfile.id, secondProfile.id], with_files: true } },
    { number: 2, pinned: false, launch: { kind: 'ssh', project_id: direct.project_id, profile_id: direct.id,
      name: direct.name, hop_ids: [], with_files: false } },
  ] });
  const closing = page.waitForEvent('dialog');
  requestClose(process.env.STACKPORT_TEST_WINDOW_PID);
  const confirm = await closing;
  assert.match(confirm.message(), /열린 터미널 2개/);
  await Promise.all([page.waitForEvent('close'), confirm.accept()]);
  await verifyHopsClosed(first, second);
  const connectionCounts = () => [first.stats.attempts, second.stats.attempts, target.stats.passwords, target.stats.subsystem];
  const initial = connectionCounts();

  await withSecondDesktopInstance(root, async (_, restored) => {
    const directTab = titles(restored).getByRole('tab', { name: `SSH 2 · ${direct.name}`, exact: true });
    const routeTab = titles(restored).getByRole('tab', { name: `SSH 1 · ${profile.name}`, exact: true });
    await directTab.waitFor();
    assert.equal(await directTab.getAttribute('aria-selected'), 'true');
    assert.equal(await titles(restored).getByRole('tab').first().getAttribute('aria-label'), `SSH 1 · ${profile.name}`);
    assert.equal(await routeTab.getByText('고정됨', { exact: true }).count(), 1);
    assert.equal(await shell(restored).count(), 0);
    await restored.getByRole('button', { name: 'SSH 다시 연결', exact: true }).click();
    assert.equal(await sshDialog(restored).getByLabel('파일 탐색 함께 열기').isChecked(), false);
    assert.deepEqual(connectionCounts(), initial);
    await finishDirect(await prepareDirect(restored));
    await sshDialog(restored).waitFor({ state: 'detached' });
    await shell(restored).getByText('ROUTED_SHELL_READY', { exact: true }).waitFor();
    assert.deepEqual(connectionCounts(), [initial[0], initial[1], initial[2] + 1, initial[3]]);

    await routeTab.click();
    await restored.getByRole('button', { name: 'SSH 다시 연결', exact: true }).click();
    const route = restored.getByRole('dialog', { name: '경유 서버로 SSH 터미널 연결', exact: true });
    assert.equal(await route.getByLabel('경유 1 서버').inputValue(), firstProfile.id);
    assert.equal(await route.getByLabel('경유 2 서버').inputValue(), secondProfile.id);
    assert.equal(await route.getByLabel('파일 탐색 함께 열기').isChecked(), true);
    assert.deepEqual(connectionCounts(), [initial[0], initial[1], initial[2] + 1, initial[3]]);
    for (const [stage, value] of [['경유 1', 'fixture-first'], ['경유 2', 'fixture-second'], ['대상 · 경유 대상', password]]) {
      const input = route.getByRole('group', { name: stage, exact: true }).getByLabel('SSH 암호', { exact: true });
      assert.equal(await input.inputValue(), '');
      await input.fill(value);
    }
    assert.equal(await route.getByLabel('운영 환경 확인').inputValue(), '');
    await route.getByLabel('운영 환경 확인').fill('PROD');
    await route.getByRole('button', { name: 'SSH 터미널 연결', exact: true }).click();
    await route.waitFor({ state: 'detached' });
    await shell(restored).getByText('ROUTED_SHELL_READY', { exact: true }).waitFor();
    await restored.getByRole('region', { name: '원격 파일', exact: true }).getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(await titles(restored).getByRole('tab').count(), 2);
    assert.equal(await titles(restored).getByRole('tab').first().getAttribute('aria-selected'), 'true');
    assert.equal(await titles(restored).getByRole('tab').first().getByText('고정됨', { exact: true }).count(), 1);
  });
}

async function addSshFixtureProfile(page, name, port, environment) {
  await page.getByRole('button', { name: 'SSH 연결 추가' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('연결 이름').fill(name);
  await dialog.getByLabel('호스트 또는 IP').fill('127.0.0.1');
  await dialog.getByLabel('포트', { exact: true }).fill(String(port));
  await dialog.getByLabel('사용자 이름').fill('stackport');
  await dialog.locator('select').selectOption(environment);
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('button', { name: `SSH ${name} 연결`, exact: true }).waitFor();
}

async function main() {
  assert.ok(root && path.isAbsolute(root), 'The test requires a fresh isolated root.');
  const local = path.join(root, '로컬 폴더');
  fs.mkdirSync(local);
  fs.mkdirSync(path.join(local, '하위 폴더'));
  fs.writeFileSync(path.join(local, '로컬 파일.txt'), 'fixture');
  fs.writeFileSync(path.join(local, '로컬 문서.json'), '\uFEFF' + jsonSource);
  const two = path.join(local, 'sort-2.txt');
  const ten = path.join(local, 'sort-10.txt');
  fs.writeFileSync(two, '22');
  fs.writeFileSync(ten, '1234567890');
  fs.utimesSync(two, 1700000000, 1700000000);
  fs.utimesSync(ten, 1600000000, 1600000000);
  const keyFile = path.join(root, 'encrypted-identity');
  const sshKeygen = path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh-keygen.exe');
  const agentKey = process.env.STACKPORT_SFTP_AGENT_ONLY === '1' ? utils.generateKeyPairSync('ed25519') : null;
  const operationsOnly = process.env.STACKPORT_SFTP_OPERATIONS_ONLY === '1';
  if (!agentKey) execFileSync(sshKeygen, ['-q', '-t', 'ed25519', '-N', passphrase, '-f', keyFile], { stdio: 'pipe' });
  const identity = utils.parseKey(agentKey?.public ?? fs.readFileSync(keyFile + '.pub'));
  if (identity instanceof Error) throw identity;
  const original = makeHost();
  const showBanner = process.env.STACKPORT_SFTP_INTERACTIVE_ONLY === '1' || process.env.STACKPORT_SFTP_SECOND_ONLY === '1';
  let server = await startHost(original, identity, 0, false, showBanner ? authBanner : undefined);
  const port = server.port;
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9331');
  const page = browser.contexts().flatMap(context => context.pages())[0];
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const command = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const remote = page.getByRole('region', { name: '원격 파일', exact: true });
  const connect = page.getByRole('button', { name: 'SFTP 연결', exact: true });
  const confirm = page.getByLabel('운영 환경 확인');

  try {
    if (process.env.STACKPORT_SSH_RECONNECT_ONLY === '1' || process.env.STACKPORT_SSH_GRID_ONLY === '1'
      || process.env.STACKPORT_SFTP_PAIR_ONLY === '1' || process.env.STACKPORT_SFTP_INTERACTIVE_ONLY === '1'
      || process.env.STACKPORT_SFTP_SECOND_ONLY === '1' || agentKey || operationsOnly) {
      await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
      const { data_directory } = await command('get_runtime_info');
      const relative = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(data_directory));
      assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep),
        'The SSH test requires a disposable app under STACKPORT_TEST_ROOT.');
    }
    if (process.env.STACKPORT_SFTP_RESUME_ONLY === '1') {
      assert.notEqual(process.env.STACKPORT_SFTP_ROUTE_CREDENTIALS, '1');
      await verifyRoutedSftp(page, command, identity);
      assert.deepEqual(errors, []);
      console.log('Windows file-only SFTP restart passed (other project, direct and routed credentials, and cleared disconnect).');
      return;
    }
    if (process.env.STACKPORT_SSH_RESUME_ONLY === '1') {
      assert.notEqual(process.env.STACKPORT_SFTP_ROUTE_CREDENTIALS, '1');
      await verifyRoutedSftp(page, command, identity);
      assert.deepEqual(errors, []);
      console.log('Windows SSH tab restart passed (selection, pin, route order, explicit production approval, and linked SFTP).');
      return;
    }
    if (process.env.STACKPORT_SSH_GROUP_ONLY === '1') {
      await verifySshGroup(page, command, server, original, identity);
      assert.deepEqual(errors, []);
      console.log('Windows SSH group selection, host keys, production approval, linked tabs, cancellation, saved order, prerequisite skips and reset passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_ROUTE_ONLY === '1' || process.env.STACKPORT_SFTP_ROUTE_RECOVERY_ONLY === '1') {
      await verifyRoutedSftp(page, command, identity);
      assert.deepEqual(errors, []);
      if (process.env.STACKPORT_SFTP_ROUTE_RECOVERY_ONLY === '1') {
        console.log('SFTP queue recovery over the same two SSH jumps passed.');
        return;
      }
      console.log('Two SSH jumps, per-host verification, automatic separate SFTP, replacement-key rejection, routed PTY input/output, resizing, exit and disconnect passed.');
      if (process.env.STACKPORT_SFTP_ROUTE_CREDENTIALS === '1') console.log('All three routed credentials saved after success, rejected stale pins before authentication, and reused after opening a new terminal.');
      return;
    }
    await page.getByRole('button', { name: '새 프로젝트' }).click();
    await page.getByLabel('이름', { exact: true }).fill('SFTP 검증');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await addSshFixtureProfile(page, '운영 파일 서버', port, 'PROD');
    await page.getByRole('button', { name: '파일 탐색', exact: true }).click();
    await page.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
    await page.getByText(original.fingerprint, { exact: true }).waitFor();
    await page.getByLabel('별도로 받은 지문과 일치합니다').check();
    await page.getByRole('button', { name: '확인한 키 신뢰' }).click();

    const [project] = await command('list_projects');
    const [profile] = await command('list_ssh_profiles', { projectId: project.id });
    if (agentKey) {
      await require('./ssh-agent.cjs')({ page, command, server, profile, root, agentKey, challengeCode, waitForSshDisconnect, startHost, makeHost });
      assert.deepEqual(errors, []);
      console.log('Windows SSH agent selection, stale keys, signing refusal, diagnostics, shared SFTP and additional authentication passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_SECOND_ONLY === '1') {
      await verifySecondFactorSftp(page, command, server, keyFile, true);
      assert.deepEqual(errors, []);
      console.log('Password and signed encrypted-key logins with separate SSH challenges, cancellation, shared SFTP and fresh manual fallback passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_INTERACTIVE_ONLY === '1') {
      await verifyNativeInteractiveSftp(page, command, server);
      assert.deepEqual(errors, []);
      console.log('Multi-round native SSH authentication, cancellation, saved SFTP, diagnostics and shared file access passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_PAIR_ONLY === '1') {
      await verifySftpPair(page, command, profile, server, identity);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP comparison and verified file copy between independent standalone and linked sessions passed.');
      return;
    }
    if (process.env.STACKPORT_SSH_GRID_ONLY === '1') {
      await require('./ssh-terminal-grid.cjs')({ page, command, profile, server, password, root });
      assert.deepEqual(errors, []);
      console.log('Split SSH terminals, per-pane SFTP paths, input isolation and foreground/background recovery passed.');
      return;
    }
    if (process.env.STACKPORT_SSH_RECONNECT_ONLY === '1') {
      const replacement = makeHost();
      await require('./ssh-reconnect.cjs')({ page, command, profile, server, password, root,
        replaceHost: () => startHost(replacement, identity, port) });
      assert.deepEqual(errors, []);
      console.log('Windows SSH disconnect, backoff, linked SFTP, no replay, stop, logout, refusal and profile revision passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_POPUP_ONLY === '1') {
      await verifyPopupLinkedSftp(page, command, server);
      assert.deepEqual(errors, []);
      console.log('Popup SSH, automatic shared SFTP, fold and reopen, workspace restoration and channel reuse passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_LAYOUT_ONLY === '1') {
      await page.getByRole('button', { name: '화면 분할', exact: true }).click();
      await page.getByLabel('두 번째 도구', { exact: true }).selectOption('terminal');
      await verifyInteractivePasswordAndFullLayout(page, command, profile, server);
      assert.deepEqual(errors, []);
      console.log('Keyboard-interactive authentication and SSH with SFTP in a full workspace passed.');
      return;
    }
    if (process.env.STACKPORT_SSH_SETTINGS_ONLY === '1') {
      const { verifySshTerminalSettings } = require('./ssh-terminal-settings.cjs');
      await verifySshTerminalSettings(page, command, profile, server, password);
      assert.deepEqual(errors, []);
      console.log('SSH profile appearance, isolated native stream codecs, exact bytes and unchanged SFTP passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_DRAFT_RECOVERY_ONLY === '1') {
      await verifySftpDraftRecovery(command, server, profile);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP encrypted draft recovery passed (crash, original endpoint and digest, export, and explicit save).');
      return;
    }
    if (process.env.STACKPORT_SFTP_CREDENTIAL_ONLY === '1') {
      await verifySavedSshPassword(page, command, profile, server, identity, original.fingerprint);
      assert.deepEqual(errors, []);
      console.log('Windows saved SSH password, shared and standalone sessions, second process, key replacement and deletion passed.');
      return;
    }
    if (process.env.STACKPORT_SFTP_LINK_ONLY === '1') {
      await verifyLinkedSftp(page, command, profile, server, keyFile);
      await verifyDirectLinkedSftp(page, server);
      await verifyStandaloneAndLinkedSftp(page, server, profile.name);
      await verifyInitialDirectoryRecovery(page, command, profile, server);
      await verifySeparateSftp(page, command, server);
      await command('set_diagnostic_level', { level: 'all' });
      try { await verifyQuickSftp(page, server, original, identity); }
      finally { await command('set_diagnostic_level', { level: 'errors' }); }
      await verifySftpConnectionTest(page, command, profile, server);
      await verifyInteractivePasswordAndFullLayout(page, command, profile, server);
      assert.deepEqual(errors, []);
      console.log('Quick SFTP, linked SSH connections, per-tab file sessions and history, directory input without automatic Enter, standalone restoration, fallback transports, and manual recovery passed.');
      return;
    }
    const authentication = { kind: 'password', password };
    await assert.rejects(command('open_sftp', { profile, confirmation: '', authentication }), /운영 환경/);
    await assert.rejects(command('open_sftp', { profile: { ...profile, revision: profile.revision + 1 }, confirmation: 'PROD', authentication }), /변경/);
    assert.equal(server.stats.passwords, 0);
    if (process.env.STACKPORT_SFTP_TREE_ONLY === '1') {
      server.uploads.treeRequests = [];
      server.uploads.comparisonDirectories.set('/home/stackport/.숨긴 폴더', []);
      fs.mkdirSync(path.join(local, '하위 폴더', '로컬 자료'));
    }
    await page.getByLabel('SSH 암호', { exact: true }).fill(password);
    await confirm.fill('PROD');
    await connect.click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    if (process.env.STACKPORT_SFTP_TREE_ONLY === '1') {
      await verifyFolderTrees(page, remote, local, server);
      assert.deepEqual(errors, []);
      console.log('Local and SFTP folder trees passed lazy expansion, permission retry, filtering, transfer targets, navigation history, and single-session checks.');
      return;
    }
    if (process.env.STACKPORT_SFTP_ARCHIVE_ONLY === '1') {
      for (const format of ['zip', 'tar', 'tar.gz']) await verifyArchiveOperations(page, remote, server.uploads, format);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP ZIP, TAR, and TAR.GZ create and extract passed (external readers, nested files, empty folders, PROD, conflict, and source digest).');
      return;
    }
    if (process.env.STACKPORT_SFTP_QUEUE_RECOVERY_ONLY === '1') {
      await verifyQueueRecovery(page, command, profile, authentication, remote, local, server);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP queue recovery passed (read offsets, restart on changed files, cleanup, upload publication, and original endpoint binding).');
      return;
    }
    if (process.env.STACKPORT_SFTP_BATCH_DELETE_ONLY === '1') {
      await verifyBatchDelete(page, command, profile, authentication, remote, server.uploads);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP batch deletion passed (review, PROD, changed targets, empty folders, verified and partial results, token scope, and audit).');
      return;
    }
    if (process.env.STACKPORT_SFTP_INSPECT_ONLY === '1') {
      await verifyFolderInspection(page, remote, server.uploads);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP folder inspection passed (verified duplicates, hidden files, links, empty and unreadable folders, changed files, and size limits).');
      return;
    }
    if (process.env.STACKPORT_SFTP_OVERWRITE_ONLY === '1') {
      await verifyOverwriteQueue(page, command, profile, authentication, remote, local, server.uploads);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP reviewed overwrite passed (both directions, PROD approval, skipping, hashes, changed files, and one-time approval).');
      return;
    }
    if (operationsOnly) {
      await verifyTransferMonitor(page, local, server.uploads);
      assert.deepEqual(errors, []);
      console.log('SFTP operations monitor passed (active upload, nested Escape, completed queue, and private paths).');
      return;
    }
    if (process.env.STACKPORT_SFTP_QUEUE_ONLY === '1') {
      await verifyTransferQueue(page, remote, local, server.uploads);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP multi-file upload and download passed (collision policies, metadata and SHA-256 comparison, concurrent publication protection, cancellation, and retry).');
      return;
    }
    if (process.env.STACKPORT_SFTP_DRAG_ONLY === '1') {
      await verifyFileDrag(page, remote, local, server.uploads);
      assert.deepEqual(errors, []);
      console.log('Windows SFTP drag and drop passed (single and selected files, folder targets, compact panes, and review before transfer).');
      return;
    }
    assert.equal(await page.getByRole('button', { name: '폴더 비교', exact: true }).isDisabled(), true);
    const remotePath = remote.getByLabel('원격 파일 경로', { exact: true });
    const remoteBack = remote.getByRole('button', { name: '원격 파일 뒤로', exact: true });
    const remoteForward = remote.getByRole('button', { name: '원격 파일 앞으로', exact: true });
    const remoteFilter = remote.getByRole('searchbox', { name: '원격 파일 이름으로 찾기' });
    assert.equal(await remotePath.inputValue(), '/home/stackport');
    assert.equal(await remoteBack.isDisabled(), true);
    assert.equal(await remoteForward.isDisabled(), true);
    await remote.getByRole('row').filter({ has: page.getByRole('cell', { name: '대시보드.txt', exact: true }) })
      .getByText('0640 · 42/9', { exact: true }).waitFor();
    assert.equal(await remote.getByText('.숨김', { exact: true }).count(), 0);
    await remote.getByLabel('숨김 파일 표시').check();
    await remote.getByText('.숨김', { exact: true }).waitFor();
    await remote.getByRole('button', { name: '문서', exact: true }).click();
    await remote.getByText('보고서.txt', { exact: true }).waitFor();
    await remoteBack.click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(await remoteBack.isDisabled(), true);
    await remoteForward.click();
    await remote.getByText('보고서.txt', { exact: true }).waitFor();
    await remote.getByRole('button', { name: '원격 파일 상위 폴더' }).click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    server.uploads.unavailableDirectories.add('/home/stackport/문서');
    await remoteBack.click();
    await remote.getByRole('alert').getByText(/경로가 없거나/).waitFor();
    assert.equal(await remotePath.inputValue(), '/home/stackport');
    assert.equal(await remoteForward.isDisabled(), true);
    server.uploads.unavailableDirectories.clear();
    await remoteFilter.press('Alt+ArrowLeft');
    await remote.getByText('보고서.txt', { exact: true }).waitFor();
    assert.equal(await remoteForward.isEnabled(), true);
    await remoteFilter.press('Control+l');
    assert.equal(await remotePath.evaluate(input => input === document.activeElement && input.selectionStart === 0 && input.selectionEnd === input.value.length), true);
    await remotePath.fill('/home');
    await remotePath.press('Enter');
    await remote.getByRole('button', { name: 'stackport', exact: true }).waitFor();
    assert.equal(await remoteForward.isDisabled(), true);
    await remote.getByRole('button', { name: 'stackport', exact: true }).click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    await remotePath.fill('/missing');
    await remote.getByRole('button', { name: '이동', exact: true }).click();
    await remote.getByRole('alert').getByText(/경로가 없거나/).waitFor();
    await remote.getByRole('button', { name: '원격 파일 새로고침' }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="원격 파일 경로"]').value === '/home/stackport');
    assert.equal(server.stats.passwords, 1);
    assert.equal(server.stats.subsystem, 1);
    await verifyRemoteDirectoryFollow(page, remote);

    const localPane = page.getByRole('region', { name: '로컬 파일' });
    await localPane.getByLabel('로컬 파일 경로').fill(local);
    await localPane.getByRole('button', { name: '이동', exact: true }).click();
    await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();
    const localBack = localPane.getByRole('button', { name: '로컬 파일 뒤로', exact: true });
    const localForward = localPane.getByRole('button', { name: '로컬 파일 앞으로', exact: true });
    assert.equal(await localBack.isDisabled(), true);
    await localPane.getByRole('button', { name: '하위 폴더' }).click();
    await localPane.getByText('표시할 파일이 없습니다.').waitFor();
    await localBack.click();
    await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();
    assert.equal(await localBack.isDisabled(), true);
    await localForward.click();
    await localPane.getByText('표시할 파일이 없습니다.').waitFor();
    assert.equal(await remotePath.inputValue(), '/home/stackport');
    await localPane.getByRole('button', { name: '로컬 파일 상위 폴더' }).click();
    await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();

    const fileNames = pane => pane.locator('.files-table tbody td:first-child').allTextContents();
    const column = (pane, name) => pane.getByRole('columnheader', { name, exact: true });
    const sort = (pane, name) => column(pane, name).getByRole('button', { name, exact: true }).click();
    const localFilter = localPane.getByRole('searchbox', { name: '로컬 파일 이름으로 찾기' });
    await localFilter.fill('SORT-');
    assert.deepEqual(await fileNames(localPane), ['sort-2.txt', 'sort-10.txt']);
    assert.equal(await column(localPane, '이름').getAttribute('aria-sort'), 'ascending');
    await sort(localPane, '크기');
    assert.deepEqual(await fileNames(localPane), ['sort-2.txt', 'sort-10.txt']);
    await sort(localPane, '크기');
    assert.deepEqual(await fileNames(localPane), ['sort-10.txt', 'sort-2.txt']);
    assert.equal(await column(localPane, '크기').getAttribute('aria-sort'), 'descending');
    await sort(localPane, '수정');
    assert.deepEqual(await fileNames(localPane), ['sort-10.txt', 'sort-2.txt']);
    await sort(localPane, '수정');
    assert.deepEqual(await fileNames(localPane), ['sort-2.txt', 'sort-10.txt']);
    await remoteFilter.fill('BIN');
    await sort(remote, '크기');
    assert.deepEqual(await fileNames(remote), ['전송.bin', '느린 파일.bin']);
    assert.equal(await localFilter.inputValue(), 'SORT-');
    assert.equal(await column(localPane, '수정').getAttribute('aria-sort'), 'descending');
    await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="원격 파일 새로고침"]').disabled);
    assert.equal(await remoteFilter.inputValue(), 'BIN');
    await remoteFilter.fill('없는 이름 [x]');
    await remote.getByText('이름이 일치하는 항목이 없습니다.', { exact: true }).waitFor();
    await remoteFilter.press('Escape');
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    await localPane.getByRole('button', { name: '로컬 파일 이름 검색 지우기', exact: true }).click();
    assert.equal(await localFilter.inputValue(), '');
    await localFilter.fill('하위');
    await localPane.getByRole('button', { name: '하위 폴더', exact: true }).click();
    await localPane.getByText('표시할 파일이 없습니다.', { exact: true }).waitFor();
    assert.equal(await localFilter.inputValue(), '');
    await localPane.getByRole('button', { name: '로컬 파일 상위 폴더', exact: true }).click();
    await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();

    await page.setViewportSize({ width: 900, height: 600 });
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    await localPane.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '로컬 파일 보기', exact: true }).press('Enter');
    await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();
    await localFilter.fill('SORT-');
    await remote.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '원격 파일 보기', exact: true }).press('Enter');
    assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport');
    await page.getByRole('button', { name: '로컬 파일 보기', exact: true }).press('Enter');
    assert.equal(await localFilter.inputValue(), 'SORT-');
    await localFilter.press('Escape');
    await page.getByRole('button', { name: '원격 파일 보기', exact: true }).press('Enter');
    await remoteBack.click();
    await remote.getByRole('button', { name: 'stackport', exact: true }).waitFor();
    await remoteForward.click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });

    await verifyFolderComparison(page, local, server.uploads);
    await verifySyncAdditions(page, remote, localPane, local, server.uploads);
    await verifyPermissions(page, remote, server.uploads, 'lsetstat');
    await verifyPreviews(page, remote, localPane, server.uploads);
    await verifyDownloads(page, remote, local);
    await verifyUploads(page, remote, localPane, local, server.uploads);
    await verifyNewFolder(page, remote, server.uploads);
    await verifyRenames(page, remote, server.uploads);
    await verifyMoves(page, remote, server.uploads);
    await verifyCopies(page, remote, server.uploads, local);
    await verifyDeletes(page, remote, server.uploads);
    if (await verifyEditor(page, remote, server.uploads, local)) {
      assert.deepEqual(errors, []);
      console.log('Native Windows exit exported the draft before closing; the remote original was unchanged.');
      return;
    }

    await page.getByRole('button', { name: 'SFTP 연결 끊기' }).click();
    server.uploads.advertiseEdit = false;
    server.uploads.advertisePermissions = false;
    await page.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
    await page.getByLabel('인증 방식').selectOption('private_key');
    await page.getByLabel('개인 키 파일 경로').fill(keyFile);
    await page.getByLabel('개인 키 암호 (선택)').fill(passphrase);
    await confirm.fill('PROD');
    await connect.click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(server.stats.signatures, 1);
    assert.equal(server.stats.subsystem, 2);
    await verifyPermissions(page, remote, server.uploads, 'setstat');
    await verifyEditorCopyOnly(page, remote, server.uploads);
    await page.getByRole('button', { name: 'SFTP 연결 끊기' }).click();
    await connect.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
    await verifySecondFactorSftp(page, command, server, keyFile);
    const updatedProfile = await verifyDeleteToken(command, profile, authentication, server.uploads);

    await server.close();
    server = await startHost(makeHost(), identity, port);
    await assert.rejects(command('open_sftp', { profile: updatedProfile, confirmation: 'PROD', authentication }), /호스트 키/);
    assert.equal(server.stats.passwords, 0);
    assert.equal(server.stats.subsystem, 0);
    await verifyFileAudit(page, command, project, profile, local);
    await verifyRoutedSftp(page, command, identity);
    assert.deepEqual(errors, []);
    console.log('Pinned SFTP host, previews, verified transfers, remote file edits and operations, production confirmation and audit passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

async function verifyFileDrag(page, remote, folder, uploads) {
  const local = page.getByRole('region', { name: '로컬 파일', exact: true });
  const queue = action => page.getByRole('dialog', { name: `파일 일괄 ${action}`, exact: true });
  const dragged = (pane, name) => pane.locator('.files-entry[draggable="true"]').filter({ hasText: name });
  const fileItem = (dialog, name) => dialog.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
  const remotePath = remote.getByLabel('원격 파일 경로', { exact: true });

  assert.equal(await dragged(remote, '보고서.html').count(), 0, 'A local destination is needed for a drag.');
  const desktopName = '탐색기에서 올린 파일.txt';
  const desktopSource = path.join(root, desktopName);
  fs.writeFileSync(desktopSource, 'desktop-drop fixture');
  const upload = queue('업로드');
  await emitDesktopFileDrop(page, remote.getByRole('button', { name: '문서', exact: true }), [desktopSource]);
  await upload.getByText('/home/stackport/문서', { exact: true }).waitFor();
  await fileItem(upload, desktopName).getByText('대기', { exact: true }).waitFor();
  assert.equal(uploads.files.has(`/home/stackport/문서/${desktopName}`), false);
  await upload.getByRole('button', { name: '업로드 시작', exact: true }).click();
  await fileItem(upload, desktopName).getByText('완료', { exact: true }).waitFor();
  assert.equal(uploads.files.get(`/home/stackport/문서/${desktopName}`)?.data.toString(), 'desktop-drop fixture');
  await upload.getByRole('button', { name: '닫기', exact: true }).click();
  await local.getByLabel('로컬 파일 경로').fill(folder);
  await local.getByRole('button', { name: '이동', exact: true }).click();
  await dragged(local, '로컬 파일.txt').waitFor();
  assert.equal(await remotePath.evaluate(target => {
    const foreign = new DataTransfer();
    foreign.setData('application/x-stackport-files', 'foreign-marker');
    return target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: foreign }));
  }), true);
  await dragged(local, '로컬 파일.txt').dragTo(local.getByLabel('로컬 파일 경로'));
  assert.equal(await queue('업로드').count(), 0, 'A drop on the source pane does not open a transfer.');

  await dragged(local, '로컬 파일.txt').dragTo(remote.getByRole('button', { name: '문서', exact: true }));
  await upload.getByText('/home/stackport/문서', { exact: true }).waitFor();
  await fileItem(upload, '로컬 파일.txt').getByText('대기', { exact: true }).waitFor();
  assert.equal(uploads.files.has('/home/stackport/문서/로컬 파일.txt'), false);
  await upload.getByRole('button', { name: '업로드 시작', exact: true }).click();
  await fileItem(upload, '로컬 파일.txt').getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(uploads.files.get('/home/stackport/문서/로컬 파일.txt')?.data, fs.readFileSync(path.join(folder, '로컬 파일.txt')));
  await upload.getByRole('button', { name: '닫기', exact: true }).click();

  await local.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
  for (const name of ['로컬 문서.json', 'sort-10.txt']) {
    await local.getByRole('checkbox', { name: `${name} 선택`, exact: true }).check();
  }
  await dragged(local, 'sort-10.txt').dragTo(remotePath);
  await upload.getByText('/home/stackport', { exact: true }).waitFor();
  assert.deepEqual(await upload.getByRole('listitem').locator('strong').allTextContents(), ['로컬 문서.json', 'sort-10.txt']);
  assert.equal(uploads.files.has('/home/stackport/sort-10.txt'), false);
  await upload.getByRole('button', { name: '업로드 시작', exact: true }).click();
  await upload.getByText('2개 · 완료 2개', { exact: true }).waitFor();
  assert.equal(uploads.files.get('/home/stackport/sort-10.txt')?.data.toString(), '1234567890');
  await upload.getByRole('button', { name: '닫기', exact: true }).click();

  const download = queue('다운로드');
  await dragged(remote, '보고서.html').dragTo(local.getByRole('button', { name: '하위 폴더', exact: true }));
  assert.equal(await download.getByLabel('로컬 저장 폴더').inputValue(), path.join(folder, '하위 폴더'));
  assert.equal(fs.existsSync(path.join(folder, '하위 폴더', '보고서.html')), false);
  await download.getByRole('button', { name: '다운로드 시작', exact: true }).click();
  await download.getByText('1개 · 완료 1개', { exact: true }).waitFor();
  assert.equal(fs.readFileSync(path.join(folder, '하위 폴더', '보고서.html'), 'utf8'), htmlSource);
  await download.getByRole('button', { name: '닫기', exact: true }).click();

  await page.setViewportSize({ width: 820, height: 760 });
  const remoteSwitch = page.getByRole('button', { name: '원격 파일 보기', exact: true });
  await remoteSwitch.waitFor();
  await dragged(local, 'sort-2.txt').dragTo(remoteSwitch);
  await upload.getByText('/home/stackport', { exact: true }).waitFor();
  await fileItem(upload, 'sort-2.txt').getByText('대기', { exact: true }).waitFor();
  await upload.getByRole('button', { name: '닫기', exact: true }).click();
  assert.equal(uploads.files.has('/home/stackport/sort-2.txt'), false, 'Dismissing the review never uploads.');
}

async function verifyTransferMonitor(page, folder, uploads) {
  const files = ['로컬 파일.txt', '로컬 문서.json'];
  const local = page.getByRole('region', { name: '로컬 파일', exact: true });
  const queue = page.getByRole('dialog', { name: '파일 일괄 업로드', exact: true });
  const open = scope => scope.getByRole('button', { name: '작업 현황', exact: true }).click();
  const monitor = page.getByRole('dialog', { name: '작업 현황', exact: true });
  const rows = monitor.locator('.operations-transfer');
  const active = monitor.locator('.operations-transfer[data-active="true"]');
  async function checkTransfers(count) {
    assert.equal(await rows.count(), count);
    for (const text of await rows.allTextContents()) {
      assert.match(text, /SFTP/);
      assert.match(text, /업로드/);
    }
    const section = monitor.locator('.operations-section').filter({ has: page.locator('.operations-transfer') });
    const markup = await section.evaluate(element => element.outerHTML);
    for (const value of [folder, path.basename(folder), '/home/stackport', ...files, password]) {
      assert.ok(!markup.includes(value), 'Transfer details must not expose paths, names, or credentials.');
    }
  }

  await local.getByLabel('로컬 파일 경로').fill(folder);
  await local.getByRole('button', { name: '이동', exact: true }).click();
  await local.getByText(files[0], { exact: true }).waitFor();
  await local.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
  for (const name of files) await local.getByRole('checkbox', { name: `${name} 선택`, exact: true }).check();
  await local.getByRole('button', { name: '선택 2개 업로드', exact: true }).click();

  // Hold the first server acknowledgment so modal checks don't race a loopback transfer.
  const held = new Promise(resolve => { uploads.holdWrite = resolve; });
  let release;
  try {
    await queue.getByRole('button', { name: '업로드 시작', exact: true }).click();
    release = await Promise.race([held, new Promise((_, reject) => {
      setTimeout(() => reject(new Error('The first queued SFTP write was not held.')), 5000).unref();
    })]);
    await open(queue);
    await active.waitFor();
    await checkTransfers(1);
    await page.keyboard.press('Escape');
    await monitor.waitFor({ state: 'detached' });
    await queue.getByRole('progressbar', { name: '업로드 진행률', exact: true }).waitFor();
    assert.equal(await queue.getByRole('button', { name: '전송 중지', exact: true }).isEnabled(), true);
  } finally {
    uploads.holdWrite = null;
    release?.();
  }

  await queue.getByText('2개 · 완료 2개', { exact: true }).waitFor();
  for (const name of files) assert.deepEqual(uploads.files.get('/home/stackport/' + name)?.data, fs.readFileSync(path.join(folder, name)));
  await queue.getByRole('button', { name: '닫기', exact: true }).click();
  await queue.waitFor({ state: 'detached' });
  await open(page.locator('.statusbar'));
  await rows.filter({ hasText: '완료' }).nth(1).waitFor();
  assert.equal(await active.count(), 0);
  await checkTransfers(2);
  await monitor.getByRole('button', { name: '종료 항목 지우기', exact: true }).click();
  await monitor.getByText('표시할 전송 내역이 없습니다.', { exact: true }).waitFor();
  assert.equal(await rows.count(), 0);
  for (const name of files) assert.deepEqual(uploads.files.get('/home/stackport/' + name)?.data, fs.readFileSync(path.join(folder, name)));
  await page.keyboard.press('Escape');
  await monitor.waitFor({ state: 'detached' });
}

async function verifyTransferQueue(page, remote, folder, uploads) {
  const local = page.getByRole('region', { name: '로컬 파일', exact: true });
  const localConflict = path.join(folder, '대시보드.txt');
  fs.writeFileSync(localConflict, 'keep existing local file');
  await local.getByLabel('로컬 파일 경로').fill(folder);
  await local.getByRole('button', { name: '이동', exact: true }).click();

  async function openQueue(pane, action, files, collision = 'error') {
    await pane.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
    for (const name of files) await pane.getByRole('checkbox', { name: `${name} 선택`, exact: true }).check();
    await pane.getByRole('button', { name: `선택 ${files.length}개 ${action}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `파일 일괄 ${action}`, exact: true });
    await dialog.getByLabel('이름 충돌 시', { exact: true }).selectOption(collision);
    await dialog.getByRole('button', { name: `${action} 시작`, exact: true }).click();
    return dialog;
  }

  const row = (dialog, name) => dialog.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
  const close = dialog => dialog.getByRole('button', { name: '닫기', exact: true }).click();
  const upload = await openQueue(local, '업로드', ['로컬 파일.txt', '대시보드.txt', '로컬 문서.json']);
  await row(upload, '로컬 문서.json').getByText('완료', { exact: true }).waitFor();
  await row(upload, '대시보드.txt').getByText('실패', { exact: true }).waitFor();
  for (const name of ['로컬 파일.txt', '로컬 문서.json']) {
    assert.deepEqual(uploads.files.get('/home/stackport/' + name)?.data, fs.readFileSync(path.join(folder, name)));
  }
  assert.equal(uploads.files.has('/home/stackport/대시보드.txt'), false);
  await close(upload);
  await remote.getByText('로컬 문서.json', { exact: true }).waitFor();

  const download = await openQueue(remote, '다운로드', ['보고서.html', '대시보드.txt', '빈 파일.txt']);
  await row(download, '빈 파일.txt').getByText('완료', { exact: true }).waitFor();
  await row(download, '대시보드.txt').getByText('실패', { exact: true }).waitFor();
  assert.equal(fs.readFileSync(path.join(folder, '보고서.html'), 'utf8'), htmlSource);
  assert.equal(fs.statSync(path.join(folder, '빈 파일.txt')).size, 0);
  assert.equal(fs.readFileSync(localConflict, 'utf8'), 'keep existing local file');
  fs.renameSync(localConflict, path.join(folder, '보존된 로컬 파일.txt'));
  await download.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
  await download.getByText('3개 · 완료 3개', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(localConflict), downloadFixtures.get('대시보드.txt').data);
  await close(download);

  const stopped = await openQueue(remote, '다운로드', ['느린 파일.bin', '전송.bin']);
  await stopped.locator('progress[value]').waitFor();
  await stopped.getByRole('button', { name: '전송 중지', exact: true }).click();
  await stopped.getByRole('button', { name: '남은 파일 전송', exact: true }).waitFor();
  await row(stopped, '느린 파일.bin').getByText('중단', { exact: true }).waitFor();
  await row(stopped, '전송.bin').getByText('대기', { exact: true }).waitFor();
  assert.equal(fs.existsSync(path.join(folder, '느린 파일.bin')), false);
  assert.equal(fs.existsSync(path.join(folder, '전송.bin')), false);
  assert.equal(fs.readdirSync(folder).some(name => name.startsWith('.stackport-download-')), false);
  await close(stopped);

  const skipUpload = await openQueue(local, '업로드', ['대시보드.txt', 'sort-2.txt'], 'skip');
  await skipUpload.getByText('2개 · 완료 1개 · 건너뜀 1개', { exact: true }).waitFor();
  await row(skipUpload, '대시보드.txt').getByText('건너뜀', { exact: true }).waitFor();
  assert.equal(uploads.files.has('/home/stackport/대시보드.txt'), false);
  assert.equal(uploads.files.get('/home/stackport/sort-2.txt')?.data.toString(), '22');
  await close(skipUpload);

  const keep = Buffer.from('keep alternate target');
  const firstRemoteAlternative = '/home/stackport/대시보드 (2).txt';
  uploads.files.set(firstRemoteAlternative, { data: keep, attrs: { ...file('').attrs, size: keep.length } });
  const renameUpload = await openQueue(local, '업로드', ['대시보드.txt'], 'rename');
  await row(renameUpload, '대시보드.txt').getByText('저장 이름 · 대시보드 (3).txt', { exact: true }).waitFor();
  if (process.env.STACKPORT_TEST_SCREENSHOT) {
    await renameUpload.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  }
  assert.deepEqual(uploads.files.get(firstRemoteAlternative)?.data, keep);
  assert.deepEqual(uploads.files.get('/home/stackport/대시보드 (3).txt')?.data, fs.readFileSync(localConflict));
  await close(renameUpload);

  const skipDownload = await openQueue(remote, '다운로드', ['대시보드.txt', '미리보기.png'], 'skip');
  await skipDownload.getByText('2개 · 완료 1개 · 건너뜀 1개', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(localConflict), downloadFixtures.get('대시보드.txt').data);
  assert.deepEqual(fs.readFileSync(path.join(folder, '미리보기.png')), downloadFixtures.get('미리보기.png').data);
  await close(skipDownload);

  fs.writeFileSync(path.join(folder, '보고서 (2).html'), keep);
  const renameDownload = await openQueue(remote, '다운로드', ['보고서.html'], 'rename');
  await row(renameDownload, '보고서.html').getByText('저장 이름 · 보고서 (3).html', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(path.join(folder, '보고서 (2).html')), keep);
  assert.equal(fs.readFileSync(path.join(folder, '보고서 (3).html'), 'utf8'), htmlSource);
  await close(renameDownload);

  uploads.behavior = 'collision';
  const concurrent = await openQueue(local, '업로드', ['sort-10.txt'], 'rename');
  await row(concurrent, 'sort-10.txt').getByText('실패', { exact: true }).waitFor();
  assert.equal(uploads.files.get('/home/stackport/sort-10.txt')?.data.toString(), 'keep');
  await concurrent.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
  await row(concurrent, 'sort-10.txt').getByText('저장 이름 · sort-10 (2).txt', { exact: true }).waitFor();
  assert.equal(uploads.files.get('/home/stackport/sort-10.txt')?.data.toString(), 'keep');
  assert.equal(uploads.files.get('/home/stackport/sort-10 (2).txt')?.data.toString(), '1234567890');
  assert.equal([...uploads.files.keys()].some(name => /\.stackport-upload-/.test(name)), false);
  await close(concurrent);

  const name = '대시보드.txt';
  const remoteOriginal = downloadFixtures.get(name).data;
  const different = Buffer.alloc(remoteOriginal.length, 81);
  fs.writeFileSync(localConflict, different);
  fs.utimesSync(localConflict, 1700000000, 1700000000);
  for (const [pane, action] of [[local, '업로드'], [remote, '다운로드']]) {
    const metadata = await openQueue(pane, action, [name], 'match_metadata');
    await row(metadata, name).getByText('파일 크기와 수정 시각이 같습니다.', { exact: true }).waitFor();
    await metadata.getByText('1개 · 완료 0개 · 건너뜀 1개', { exact: true }).waitFor();
    await close(metadata);

    const hash = await openQueue(pane, action, [name], 'match_sha256');
    await row(hash, name).getByText('이름이 같은 파일의 SHA-256이 다릅니다.', { exact: true }).waitFor();
    await close(hash);
  }
  assert.deepEqual(fs.readFileSync(localConflict), different);
  assert.equal(uploads.files.has('/home/stackport/' + name), false);

  fs.writeFileSync(localConflict, remoteOriginal);
  fs.utimesSync(localConflict, 1600000000, 1600000000);
  const modified = await openQueue(remote, '다운로드', [name], 'match_metadata');
  await row(modified, name).getByText('이름이 같은 파일의 수정 시각이 다릅니다.', { exact: true }).waitFor();
  await close(modified);
  for (const [pane, action] of [[local, '업로드'], [remote, '다운로드']]) {
    const hash = await openQueue(pane, action, [name], 'match_sha256');
    await row(hash, name).getByText('SHA-256이 같습니다.', { exact: true }).waitFor();
    await hash.getByText('1개 · 완료 0개 · 건너뜀 1개', { exact: true }).waitFor();
    if (action === '다운로드' && process.env.STACKPORT_TEST_SCREENSHOT) {
      await hash.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
    }
    await close(hash);
  }
  assert.equal(fs.statSync(localConflict).mtimeMs, 1600000000000);
  assert.equal(uploads.files.has('/home/stackport/' + name), false);

  const changed = '전송 중 수정.txt';
  fs.writeFileSync(path.join(folder, changed), downloadFixtures.get(changed).data);
  const readRace = await openQueue(remote, '다운로드', [changed], 'match_sha256');
  await row(readRace, changed).getByText('실패', { exact: true }).waitFor();
  await row(readRace, changed).getByText(/원격 파일의 크기 또는 수정 시간이 전송 중 변경/).waitFor();
  assert.deepEqual(fs.readFileSync(path.join(folder, changed)), downloadFixtures.get(changed).data);
  await close(readRace);

  const slow = '느린 파일.bin';
  const slowPath = path.join(folder, slow);
  fs.writeFileSync(slowPath, downloadFixtures.get(slow).data);
  const cancelledHash = await openQueue(remote, '다운로드', [slow, '전송.bin'], 'match_sha256');
  await cancelledHash.getByText(/SHA-256 확인/).waitFor();
  await cancelledHash.getByRole('button', { name: '전송 중지', exact: true }).click();
  await row(cancelledHash, slow).getByText('중단', { exact: true }).waitFor();
  await row(cancelledHash, '전송.bin').getByText('대기', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(slowPath), downloadFixtures.get(slow).data);
  assert.equal(fs.existsSync(path.join(folder, '전송.bin')), false);
  await close(cancelledHash);

  // Resume continues after the paused entry, leaving prior failures for an explicit retry.
  fs.writeFileSync(localConflict, 'a file with a different length');
  const paused = await openQueue(remote, '다운로드', ['대시보드.txt', slow, '전송.bin'], 'match_sha256');
  await row(paused, '대시보드.txt').getByText('실패', { exact: true }).waitFor();
  await row(paused, slow).getByText('전송 중', { exact: true }).waitFor();
  await paused.getByRole('button', { name: '일시정지', exact: true }).click();
  const resume = paused.getByRole('button', { name: '전송 재개', exact: true });
  await resume.waitFor();
  assert.ok(await resume.evaluate(button => button === document.activeElement));
  await row(paused, slow).getByText('건너뜀', { exact: true }).waitFor();
  assert.ok(await paused.getByLabel('로컬 저장 폴더').isDisabled());
  assert.ok(await paused.getByLabel('이름 충돌 시').isDisabled());
  assert.equal(fs.existsSync(path.join(folder, '전송.bin')), false);
  fs.renameSync(localConflict, path.join(folder, '일시정지 이전.txt'));
  await resume.click();
  await row(paused, '전송.bin').getByText('완료', { exact: true }).waitFor();
  assert.equal(fs.existsSync(localConflict), false);
  await paused.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
  await row(paused, '대시보드.txt').getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(localConflict), downloadFixtures.get('대시보드.txt').data);
  assert.deepEqual(fs.readFileSync(path.join(folder, '전송.bin')), downloadFixtures.get('전송.bin').data);
  await close(paused);
}

async function verifyArchiveOperations(page, remote, uploads, format) {
  const parent = '/home/stackport';
  const name = '보관 원본 ' + format;
  const archive = '검증.' + format;
  const expanded = '새 압축 해제 ' + format;
  const text = Buffer.from('압축 파일 검증');
  const source = `${parent}/${name}`;
  for (const suffix of ['', '/내부', '/빈 폴더']) uploads.comparisonDirectories.set(source + suffix, []);
  uploads.files.set(source + '/내부/문서.txt', { data: text, attrs: { ...file('').attrs, size: text.length } });
  await remote.getByLabel('원격 파일 경로').fill(parent);
  await remote.getByRole('button', { name: '이동', exact: true }).click();
  await remote.getByRole('button', { name: `${name} 보관 파일 만들기`, exact: true }).click();
  const create = page.getByRole('dialog', { name: '보관 파일 만들기', exact: true });
  const submit = create.getByRole('button', { name: '보관 파일 만들기', exact: true });
  await create.getByText(`${name}/내부/문서.txt`, { exact: true }).waitFor();
  await create.getByText(`${name}/빈 폴더`, { exact: true }).waitFor();
  assert.equal(await submit.isDisabled(), true);
  await create.getByLabel('새 보관 파일 이름', { exact: true }).fill('검증');
  await create.getByLabel('보관 형식', { exact: true }).selectOption(format);
  await create.getByLabel('운영 환경 보관 작업 확인').fill('PROD');
  await submit.click();
  await create.waitFor({ state: 'hidden' });
  const remoteArchive = uploads.files.get(`${parent}/${archive}`);
  assert.ok(remoteArchive);
  const archiveFile = path.join(root, 'created.' + format);
  fs.writeFileSync(archiveFile, remoteArchive.data);
  const python = process.env.STACKPORT_ARCHIVE_PYTHON || 'python';
  const inspected = execFileSync(python, ['-c',
    format === 'zip'
      ? 'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps({n: None if n.endswith("/") else z.read(n).hex() for n in z.namelist()}))'
      : 'import json,sys,tarfile; t=tarfile.open(sys.argv[1]); print(json.dumps({e.name + ("/" if e.isdir() else ""): None if e.isdir() else t.extractfile(e).read().hex() for e in t.getmembers()}))',
    archiveFile], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(inspected), {
    [`${name}/`]: null, [`${name}/내부/`]: null, [`${name}/내부/문서.txt`]: text.toString('hex'), [`${name}/빈 폴더/`]: null,
  });
  const preserved = Buffer.from(remoteArchive.data);

  const unzip = remote.getByRole('button', { name: `${archive} 보관 파일 풀기`, exact: true });
  const extract = page.getByRole('dialog', { name: '보관 파일 풀기', exact: true });
  const destination = extract.getByLabel('새 폴더 이름', { exact: true });
  const confirm = extract.getByLabel('운영 환경 보관 작업 확인', { exact: true });
  const unpack = extract.getByRole('button', { name: '보관 파일 풀기', exact: true });
  async function review(output) {
    await unzip.click();
    await extract.getByText(`${name}/내부/문서.txt`, { exact: true }).waitFor();
    await destination.fill(output);
    await confirm.fill('PROD');
  }
  await review(name);
  await unpack.click();
  await extract.getByRole('alert').getByText(/같은 이름/).waitFor();
  await page.keyboard.press('Escape');
  await extract.waitFor({ state: 'hidden' });
  assert.deepEqual(uploads.files.get(source + '/내부/문서.txt').data, text);

  await review(expanded);
  remoteArchive.data[40] ^= 1;
  await unpack.click();
  await extract.getByRole('alert').getByText(/원격 보관 파일의 내용이 변경/).waitFor();
  await page.keyboard.press('Escape');
  await extract.waitFor({ state: 'hidden' });
  remoteArchive.data = preserved;

  await review(expanded);
  if (process.env.STACKPORT_TEST_SCREENSHOT && format === 'tar.gz') {
    await extract.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  }
  await unpack.click();
  await extract.waitFor({ state: 'hidden' });
  assert.deepEqual(uploads.files.get(`${parent}/${expanded}/${name}/내부/문서.txt`).data, text);
  assert.equal([...uploads.files.keys()].some(file => file.includes('.stackport-archive-')), false);
  await remote.getByLabel('원격 파일 경로').fill(`${parent}/${expanded}/${name}`);
  await remote.getByRole('button', { name: '이동', exact: true }).click();
  await remote.getByRole('button', { name: '빈 폴더', exact: true }).waitFor();
  assert.deepEqual(uploads.files.get(`${parent}/${archive}`).data, preserved);

  if (format === 'tar.gz') {
    const external = '외부 PAX.tar.gz';
    const externalPath = path.join(root, 'external.tar.gz');
    execFileSync(python, ['-c', [
      'import io,sys,tarfile',
      'with tarfile.open(sys.argv[1], "w:gz", format=tarfile.PAX_FORMAT) as archive:',
      '    data = "외부에서 만든 자료".encode()',
      '    member = tarfile.TarInfo("독립/한글.txt")',
      '    member.size = len(data)',
      '    archive.addfile(member, io.BytesIO(data))',
    ].join('\n'), externalPath]);
    const data = fs.readFileSync(externalPath);
    uploads.files.set(`${parent}/${external}`, { data, attrs: { ...file('').attrs, size: data.length } });
    await remote.getByLabel('원격 파일 경로').fill(parent);
    await remote.getByRole('button', { name: '이동', exact: true }).click();
    await remote.getByRole('button', { name: `${external} 보관 파일 풀기`, exact: true }).click();
    await extract.getByText('독립/한글.txt', { exact: true }).waitFor();
    await destination.fill('외부 압축 해제');
    await confirm.fill('PROD');
    await unpack.click();
    await extract.waitFor({ state: 'hidden' });
    assert.equal(uploads.files.get(`${parent}/외부 압축 해제/독립/한글.txt`).data.toString(), '외부에서 만든 자료');
  }
}

async function verifyQueueRecovery(page, command, profile, authentication, remote, folder, server) {
  const { uploads } = server;
  const rootPath = '/home/stackport';
  const remotePath = name => `${rootPath}/${name}`;
  const disconnect = () => { for (const client of server.clients) client.end(); };
  const local = page.getByRole('region', { name: '로컬 파일', exact: true });
  const setup = () => local.getByLabel('로컬 파일 경로').fill(folder);
  const go = () => local.getByRole('button', { name: '이동', exact: true }).click();

  const first = '복구한 첫 업로드.txt';
  const interrupted = '업로드 중 연결 단절.txt';
  const waiting = '복구한 다음 업로드.txt';
  const unknown = '게시 응답 유실.txt';
  const afterUnknown = '게시 이후 전송.txt';
  const payload = Buffer.alloc(75_000, 84);
  for (const name of [first, interrupted, waiting, unknown, afterUnknown]) fs.writeFileSync(path.join(folder, name), payload);
  await setup();
  await go();
  await local.getByText(first, { exact: true }).waitFor();

  function item(dialog, name) {
    return dialog.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
  }

  async function openQueue(pane, action, names, collision = 'error') {
    await pane.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
    for (const name of names) await pane.getByRole('checkbox', { name: `${name} 선택`, exact: true }).check();
    await pane.getByRole('button', { name: `선택 ${names.length}개 ${action}`, exact: true }).click();
    const queue = page.getByRole('dialog', { name: `파일 일괄 ${action}`, exact: true });
    await queue.getByLabel('이름 충돌 시', { exact: true }).selectOption(collision);
    await queue.getByRole('button', { name: `${action} 시작`, exact: true }).click();
    return queue;
  }

  async function reconnect(queue) {
    const retry = queue.getByRole('button', { name: 'SFTP 다시 연결', exact: true });
    await retry.waitFor();
    await retry.click();
    const dialog = page.getByRole('dialog', { name: '전송 대기열 다시 연결', exact: true });
    await dialog.getByRole('button', { name: 'SSH 호스트 키 확인', exact: true }).click();
    await dialog.getByLabel('SSH 암호', { exact: true }).fill(password);
    await dialog.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await dialog.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await queue.getByText('원래 SFTP 대상에 다시 연결했습니다.', { exact: true }).waitFor();
  }

  const startRemaining = queue => queue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
  const close = queue => queue.getByRole('button', { name: '닫기', exact: true }).click();
  uploads.beforeRenameReply = to => {
    if (to !== remotePath(first)) return false;
    uploads.beforeRenameReply = null;
    uploads.holdWrite = disconnect;
    return false;
  };
  const uploadQueue = await openQueue(local, '업로드', [first, interrupted, waiting]);
  await item(uploadQueue, first).getByText('완료', { exact: true }).waitFor();
  await item(uploadQueue, interrupted).getByText('실패', { exact: true }).waitFor();
  await item(uploadQueue, waiting).getByText('대기', { exact: true }).waitFor();
  const published = uploads.files.get(remotePath(first));
  assert.deepEqual(published.data, payload);
  assert.equal(uploads.files.has(remotePath(interrupted)), false);
  await reconnect(uploadQueue);
  assert.equal(uploads.files.has(remotePath(waiting)), false);
  await startRemaining(uploadQueue);
  for (const name of [interrupted, waiting]) await item(uploadQueue, name).getByText('완료', { exact: true }).waitFor();
  assert.strictEqual(uploads.files.get(remotePath(first)), published);
  assert.deepEqual(uploads.files.get(remotePath(interrupted)).data, payload);
  assert.deepEqual(uploads.files.get(remotePath(waiting)).data, payload);
  await close(uploadQueue);

  const previous = Buffer.from('기존 파일');
  uploads.files.set(remotePath(unknown), { data: previous, attrs: { ...file('').attrs, size: previous.length } });
  const unknownName = '게시 응답 유실 (2).txt';
  uploads.beforeRenameReply = to => {
    if (to !== remotePath(unknownName)) return false;
    uploads.beforeRenameReply = null;
    disconnect();
    return true;
  };
  const publicationQueue = await openQueue(local, '업로드', [unknown, afterUnknown], 'rename');
  await item(publicationQueue, unknown).getByText('저장 미확인', { exact: true }).waitFor();
  await item(publicationQueue, unknown).getByText(/게시 응답 유실 \(2\)\.txt/).waitFor();
  assert.deepEqual(uploads.files.get(remotePath(unknownName)).data, payload);
  assert.deepEqual(uploads.files.get(remotePath(unknown)).data, previous);
  if (process.env.STACKPORT_TEST_SCREENSHOT) {
    await publicationQueue.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  }
  await reconnect(publicationQueue);
  await startRemaining(publicationQueue);
  await item(publicationQueue, afterUnknown).getByText('완료', { exact: true }).waitFor();
  await item(publicationQueue, unknown).getByText('저장 미확인', { exact: true }).waitFor();
  assert.equal(uploads.files.has(remotePath('게시 응답 유실 (3).txt')), false);
  await close(publicationQueue);

  const downloadNames = ['받은 파일.txt', '읽기 중 연결 단절.txt', '나중에 받을 파일.txt'];
  for (const name of downloadNames) uploads.files.set(remotePath(name), { data: payload, attrs: { ...file('').attrs, size: payload.length } });
  const interruptedBytes = 98_000;
  const resumePayload = Buffer.from(Array.from({ length: 210_123 }, (_, index) => index % 251));
  const resumeFixture = () => ({
    data: Buffer.from(resumePayload), attrs: { ...file('').attrs, size: resumePayload.length },
    disconnectOnRead: disconnect, disconnectAfter: interruptedBytes, readOffsets: [],
  });
  const resumed = resumeFixture();
  uploads.files.set(remotePath(downloadNames[1]), resumed);
  const stagedFiles = () => fs.readdirSync(folder).filter(name => name.startsWith('.stackport-download-'));
  async function waitForPartial(queue, name) {
    await item(queue, name).getByText(/이미 받은 98,000 B를 보관했습니다/).waitFor();
    assert.equal(await queue.getByLabel('로컬 저장 폴더').isDisabled(), true);
    const partials = stagedFiles();
    assert.equal(partials.length, 1);
    const staged = path.join(folder, partials[0]);
    assert.equal(fs.statSync(staged).size, interruptedBytes);
    assert.equal(fs.existsSync(path.join(folder, name)), false);
    return staged;
  }
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  await remote.getByText(downloadNames[0], { exact: true }).waitFor();
  const downloadQueue = await openQueue(remote, '다운로드', downloadNames);
  await waitForPartial(downloadQueue, downloadNames[1]);
  await item(downloadQueue, downloadNames[2]).getByText('대기', { exact: true }).waitFor();
  const localFirst = path.join(folder, downloadNames[0]);
  assert.deepEqual(fs.readFileSync(localFirst), payload);
  assert.equal(fs.existsSync(path.join(folder, downloadNames[1])), false);
  fs.writeFileSync(localFirst, 'locally edited after the first download');
  await reconnect(downloadQueue);
  resumed.readOffsets.length = 0;
  await startRemaining(downloadQueue);
  for (const name of downloadNames.slice(1)) {
    await item(downloadQueue, name).getByText('완료', { exact: true }).waitFor();
    assert.deepEqual(fs.readFileSync(path.join(folder, name)), name === downloadNames[1] ? resumePayload : payload);
  }
  await item(downloadQueue, downloadNames[1]).getByText('98,000 B 지점부터 이어받았습니다.', { exact: true }).waitFor();
  assert.equal(resumed.readOffsets[0], interruptedBytes - 64 * 1024);
  assert.ok(resumed.readOffsets.includes(interruptedBytes));
  assert.equal(resumed.readOffsets.includes(0), false);
  assert.deepEqual(stagedFiles(), []);
  assert.equal(fs.readFileSync(localFirst, 'utf8'), 'locally edited after the first download');
  await close(downloadQueue);

  const fallbacks = [
    { name: '수정 시각 변경.bin', firstOffset: 0, change(fixture) { fixture.attrs.mtime += 10; } },
    {
      name: '겹치는 구간 변경.bin', firstOffset: interruptedBytes - 64 * 1024,
      change(fixture) { fixture.data[interruptedBytes - 100] ^= 0xff; },
    },
    {
      name: '보관한 로컬 파일 변경.bin', firstOffset: 0,
      change(_fixture, staged) {
        const bytes = fs.readFileSync(staged);
        bytes[0] ^= 0xff;
        fs.writeFileSync(staged, bytes);
      },
    },
  ];
  for (const test of fallbacks) {
    const fixture = resumeFixture();
    uploads.files.set(remotePath(test.name), fixture);
    await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
    await remote.getByText(test.name, { exact: true }).waitFor();
    const queue = await openQueue(remote, '다운로드', [test.name]);
    const staged = await waitForPartial(queue, test.name);
    test.change(fixture, staged);
    await reconnect(queue);
    fixture.readOffsets.length = 0;
    await startRemaining(queue);
    await item(queue, test.name).getByText('완료', { exact: true }).waitFor();
    await item(queue, test.name).getByText(/처음부터 받았습니다/).waitFor();
    assert.equal(fixture.readOffsets[0], test.firstOffset);
    assert.ok(fixture.readOffsets.includes(0));
    assert.deepEqual(fs.readFileSync(path.join(folder, test.name)), fixture.data);
    assert.deepEqual(stagedFiles(), []);
    await close(queue);
  }
  const removedName = '01 원격에서 삭제.bin';
  const nextName = '02 이어서 받을 파일.bin';
  uploads.files.set(remotePath(removedName), resumeFixture());
  uploads.files.set(remotePath(nextName), { data: payload, attrs: { ...file('').attrs, size: payload.length } });
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  await remote.getByText(nextName, { exact: true }).waitFor();
  const removedQueue = await openQueue(remote, '다운로드', [removedName, nextName]);
  await waitForPartial(removedQueue, removedName);
  uploads.files.delete(remotePath(removedName));
  await reconnect(removedQueue);
  await startRemaining(removedQueue);
  await item(removedQueue, removedName).getByText(/원격 경로가 없거나 이미 이동/).waitFor();
  await item(removedQueue, nextName).getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(stagedFiles(), []);
  assert.deepEqual(fs.readFileSync(path.join(folder, nextName)), payload);
  await close(removedQueue);

  const discardName = '닫으면 정리.bin';
  uploads.files.set(remotePath(discardName), resumeFixture());
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  await remote.getByText(discardName, { exact: true }).waitFor();
  const discardQueue = await openQueue(remote, '다운로드', [discardName]);
  const staged = await waitForPartial(discardQueue, discardName);
  await close(discardQueue);
  const cleanupDeadline = Date.now() + 4000;
  while (fs.existsSync(staged) && Date.now() < cleanupDeadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(fs.existsSync(staged), false);

  const saved = await command('open_sftp', { profile, authentication, confirmation: 'PROD' });
  const direct = await command('open_direct_sftp', { host: profile.host, port: profile.port, username: profile.username, authentication });
  try {
    const binding = { identity: saved.recovery_identity, location: saved.directory.location };
    await command('verify_sftp_queue_reconnection', { id: saved.id, ...binding });
    await assert.rejects(command('verify_sftp_queue_reconnection', { id: direct.id, ...binding }), /호스트 키, 연결 설정 또는 경유 순서/);
    uploads.aliases.set(rootPath, '/home');
    await assert.rejects(command('verify_sftp_queue_reconnection', { id: saved.id, ...binding }), /원격 폴더 경로가 바뀌었습니다/);
  } finally {
    uploads.aliases.clear();
    await command('close_sftp', { id: direct.id });
    await command('close_sftp', { id: saved.id });
  }

  await page.getByRole('button', { name: 'SFTP 연결 끊기', exact: true }).click();
  await page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  await ssh.getByRole('button', { name: '지문 확인' }).click();
  await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
  await ssh.getByRole('button', { name: '연결', exact: true }).click();
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await page.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  const shared = '공유 채널 복구.txt';
  fs.writeFileSync(path.join(folder, shared), payload);
  if (!await local.isVisible()) await page.getByRole('button', { name: '로컬 파일 보기', exact: true }).click();
  await setup();
  await go();
  await local.getByText(shared, { exact: true }).waitFor();
  const before = { passwords: server.stats.passwords, subsystem: server.stats.subsystem };
  uploads.holdWrite = (_reply, channel) => channel.end();
  const sharedQueue = await openQueue(local, '업로드', [shared]);
  await sharedQueue.getByRole('button', { name: 'SFTP 다시 연결', exact: true }).click();
  await sharedQueue.getByText('원래 SFTP 대상에 다시 연결했습니다.', { exact: true }).waitFor();
  assert.equal(server.stats.passwords, before.passwords);
  assert.equal(server.stats.subsystem, before.subsystem + 1);
  await startRemaining(sharedQueue);
  await item(sharedQueue, shared).getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(uploads.files.get(remotePath(shared)).data, payload);
  await close(sharedQueue);
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
}

async function verifyRoutedQueueRecovery(page, target) {
  const folder = path.join(root, 'routed-recovered-downloads');
  fs.mkdirSync(folder);
  const name = '경유 전송 복구.txt';
  const bytes = Buffer.alloc(70_000, 62);
  target.uploads.files.set(`/home/stackport/${name}`, {
    data: bytes, attrs: { ...file('').attrs, size: bytes.length },
    disconnectOnRead() { for (const client of target.clients) client.end(); },
  });
  const remote = page.getByRole('region', { name: '원격 파일', exact: true });
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  await remote.getByText(name, { exact: true }).waitFor();
  await remote.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
  await remote.getByRole('checkbox', { name: `${name} 선택`, exact: true }).check();
  await remote.getByRole('button', { name: '선택 1개 다운로드', exact: true }).click();
  const queue = page.getByRole('dialog', { name: '파일 일괄 다운로드', exact: true });
  await queue.getByLabel('로컬 저장 폴더').fill(folder);
  await queue.getByRole('button', { name: '다운로드 시작', exact: true }).click();
  await queue.getByRole('button', { name: 'SFTP 다시 연결', exact: true }).click();
  const reconnect = page.getByRole('dialog', { name: 'SSH 경유로 SFTP 연결', exact: true });
  await reconnect.getByRole('group', { name: '경유 1', exact: true }).getByText(/첫 경유 서버/).waitFor();
  await reconnect.getByRole('group', { name: '경유 2', exact: true }).getByText(/둘째 경유 서버/).waitFor();
  assert.equal(await reconnect.getByLabel('경유 1 서버').count(), 0);
  await reconnect.getByRole('group', { name: '경유 1', exact: true }).getByLabel('SSH 암호', { exact: true }).fill('fixture-first');
  await reconnect.getByRole('group', { name: '경유 2', exact: true }).getByLabel('SSH 암호', { exact: true }).fill('fixture-second');
  await reconnect.getByRole('group', { name: '대상 · 경유 대상', exact: true }).getByLabel('SSH 암호', { exact: true }).fill(password);
  await reconnect.getByLabel('운영 환경 확인').fill('PROD');
  await reconnect.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
  await reconnect.waitFor({ state: 'hidden' });
  await queue.getByText('원래 SFTP 대상에 다시 연결했습니다.', { exact: true }).waitFor();
  assert.equal(fs.existsSync(path.join(folder, name)), false);
  await queue.getByRole('button', { name: '남은 파일 전송', exact: true }).click();
  await queue.getByRole('listitem').getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(path.join(folder, name)), bytes);
  await queue.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByText('경유 첫 경유 서버 → 둘째 경유 서버', { exact: true }).waitFor();
}

async function verifyFolderInspection(page, remote, uploads) {
  const folder = '/home/stackport/폴더 검사';
  for (const suffix of ['', '/사본', '/빈 폴더', '/숨김만', '/읽을 수 없는 폴더']) {
    uploads.comparisonDirectories.set(folder + suffix, []);
  }
  uploads.unavailableDirectories.add(folder + '/읽을 수 없는 폴더');
  const writeFixture = (name, text, extra = {}, fixture = {}) => {
    const data = Buffer.from(text);
    uploads.files.set(`${folder}/${name}`, { data, attrs: { ...file('').attrs, size: data.length, ...extra }, ...fixture });
  };
  writeFixture('원본.txt', 'identical');
  writeFixture('사본/.숨은 복사본.txt', 'identical', { mtime: 1710000000 });
  writeFixture('같은 크기.txt', 'different');
  writeFixture('검사 중 수정.txt', 'identical', {}, { changed: true });
  writeFixture('숨김만/.설정', 'hidden content');
  writeFixture('외부 링크', '', { mode: 0o120777 });
  writeFixture('대용량 A.bin', '', { size: 17 * 1024 * 1024 });
  writeFixture('대용량 B.bin', '', { size: 17 * 1024 * 1024 });
  const before = [...uploads.files].map(([name, value]) => [name, Buffer.from(value.data)]);
  await remote.getByLabel('원격 파일 경로').fill(folder);
  await remote.getByRole('button', { name: '이동', exact: true }).click();
  await remote.getByText('원본.txt', { exact: true }).waitFor();
  const inspect = remote.getByRole('button', { name: '폴더 검사', exact: true });
  await inspect.click();
  const dialog = page.getByRole('dialog', { name: '원격 폴더 검사', exact: true });
  const duplicate = dialog.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^중복 내용/ }) });
  await duplicate.getByText('1그룹', { exact: true }).waitFor();
  await duplicate.getByText('원본.txt', { exact: true }).waitFor();
  await duplicate.getByText('사본/.숨은 복사본.txt', { exact: true }).waitFor();
  assert.equal(await duplicate.getByText('같은 크기.txt', { exact: true }).count(), 0);
  await duplicate.getByText('SHA-256', { exact: true }).click();
  await duplicate.getByText(createHash('sha256').update('identical').digest('hex'), { exact: true }).waitFor();
  const empty = dialog.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^빈 폴더/ }) });
  await empty.getByText('1개', { exact: true }).waitFor();
  await empty.locator('code').getByText('빈 폴더', { exact: true }).waitFor();
  assert.equal(await empty.getByText('숨김만', { exact: true }).count(), 0);
  await dialog.locator('summary').filter({ hasText: /^심볼릭 링크/ }).click();
  await dialog.getByText('외부 링크', { exact: true }).waitFor();
  await dialog.locator('summary').filter({ hasText: /^확인하지 못한 항목/ }).click();
  await dialog.getByText('읽을 수 없는 폴더', { exact: true }).waitFor();
  const changed = dialog.getByRole('listitem').filter({ has: page.getByText('검사 중 수정.txt', { exact: true }) });
  await changed.getByText(/크기 또는 수정 시간이 .* 변경/).waitFor();
  assert.equal(await dialog.getByText('파일당 SHA-256 검사 한도인 16 MiB를 초과했습니다.', { exact: true }).count(), 2);
  assert.deepEqual([...uploads.files].map(([name, value]) => [name, value.data]), before);
  assert.equal(uploads.deletions, 0);
  if (process.env.STACKPORT_TEST_SCREENSHOT) await dialog.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 420, deviceScaleFactor: 1, mobile: false });
    assert.ok(await dialog.evaluate(frame => frame.scrollWidth <= frame.clientWidth), 'Results fit in a narrow window.');
    const close = dialog.getByRole('button', { name: '닫기', exact: true });
    const beforeScroll = await close.boundingBox();
    assert.ok(await dialog.evaluate(frame => { frame.scrollTop = frame.scrollHeight; return frame.scrollTop; }) > 0);
    assert.deepEqual(await close.boundingBox(), beforeScroll, 'The close button stays visible while results scroll.');
  } finally {
    await client.send('Emulation.clearDeviceMetricsOverride');
    await client.detach();
  }
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  assert.equal(await inspect.evaluate(button => button === document.activeElement), true);

  await remote.getByLabel('원격 파일 경로').fill(folder + '/빈 폴더');
  await remote.getByRole('button', { name: '이동', exact: true }).click();
  await remote.getByText('원본.txt', { exact: true }).waitFor({ state: 'hidden' });
  await inspect.click();
  await dialog.getByText('현재 폴더', { exact: true }).waitFor();
  await dialog.getByText('확인한 파일에서 중복 내용을 찾지 못했습니다.', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
}

async function verifyOverwriteQueue(page, command, profile, authentication, remote, folder, uploads) {
  const name = '덮어쓰기 검증.txt';
  const remotePath = '/home/stackport/' + name;
  const localPath = path.join(folder, name);
  const original = Buffer.from('original remote version');
  const approved = Buffer.from('approved local version');
  fs.writeFileSync(localPath, approved);
  uploads.files.set(remotePath, { data: original, attrs: { ...file('').attrs, size: original.length } });
  const local = page.getByRole('region', { name: '로컬 파일', exact: true });
  await local.getByLabel('로컬 파일 경로').fill(folder);
  await local.getByRole('button', { name: '이동', exact: true }).click();
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();

  const review = page.getByRole('alertdialog', { name: '파일 덮어쓰기 확인', exact: true });
  const replace = review.getByRole('button', { name: '덮어쓰기', exact: true });
  const confirmation = review.getByLabel('운영 환경 덮어쓰기 확인', { exact: true });
  const skip = review.getByRole('button', { name: '이 파일 건너뛰기', exact: true });
  const item = (dialog, filename = name) => dialog.getByRole('listitem').filter({ has: page.getByText(filename, { exact: true }) });
  const close = dialog => dialog.getByRole('button', { name: '닫기', exact: true }).click();

  async function openQueue(pane, action, names = [name]) {
    await pane.getByRole('button', { name: '여러 파일 선택', exact: true }).click();
    for (const filename of names) await pane.getByRole('checkbox', { name: `${filename} 선택`, exact: true }).check();
    await pane.getByRole('button', { name: `선택 ${names.length}개 ${action}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `파일 일괄 ${action}`, exact: true });
    await dialog.getByLabel('이름 충돌 시', { exact: true }).selectOption('overwrite');
    await dialog.getByRole('button', { name: `${action} 시작`, exact: true }).click();
    return dialog;
  }

  const skipped = await openQueue(local, '업로드', [name, 'sort-2.txt']);
  await review.getByText(remotePath, { exact: true }).waitFor();
  assert.deepEqual(uploads.files.get(remotePath).data, original);
  assert.equal(await skip.evaluate(button => document.activeElement === button), true);
  assert.equal(await replace.isDisabled(), true);
  await confirmation.fill('DEV');
  assert.equal(await replace.isDisabled(), true);
  await skip.click();
  await item(skipped).getByText('덮어쓰기를 건너뛰었습니다.', { exact: true }).waitFor();
  await item(skipped, 'sort-2.txt').getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(uploads.files.get(remotePath).data, original);
  assert.equal(uploads.files.get('/home/stackport/sort-2.txt').data.toString(), '22');
  await close(skipped);

  const stopped = await openQueue(local, '업로드', [name, 'sort-10.txt']);
  await review.getByRole('button', { name: '대기열 중지', exact: true }).click();
  await item(stopped).getByText('중단', { exact: true }).waitFor();
  await item(stopped, 'sort-10.txt').getByText('대기', { exact: true }).waitFor();
  assert.equal(uploads.files.has('/home/stackport/sort-10.txt'), false);
  assert.deepEqual(uploads.files.get(remotePath).data, original);
  await close(stopped);

  const staleSource = await openQueue(local, '업로드');
  await review.getByText(localPath, { exact: true }).waitFor();
  const before = fs.statSync(localPath);
  const unexpected = Buffer.alloc(approved.length, 120);
  fs.writeFileSync(localPath, unexpected);
  fs.utimesSync(localPath, before.atime, before.mtime);
  await confirmation.fill('PROD');
  await replace.click();
  await item(staleSource).getByText(/비교 후 원본 파일의 SHA-256이 바뀌었습니다/).waitFor();
  assert.deepEqual(uploads.files.get(remotePath).data, original);
  await close(staleSource);

  fs.writeFileSync(localPath, approved);
  const staleTarget = await openQueue(local, '업로드');
  await review.getByText(remotePath, { exact: true }).waitFor();
  const external = Buffer.alloc(original.length, 121);
  uploads.files.get(remotePath).data = external;
  await confirmation.fill('PROD');
  await replace.click();
  await item(staleTarget).getByText(/비교 후 대상 파일이 바뀌었습니다/).waitFor();
  assert.deepEqual(uploads.files.get(remotePath).data, external);
  await close(staleTarget);

  const uploaded = await openQueue(local, '업로드');
  await review.getByText(remotePath, { exact: true }).waitFor();
  if (process.env.STACKPORT_TEST_SCREENSHOT) await review.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  await confirmation.fill('PROD');
  await replace.click();
  await item(uploaded).getByText('완료', { exact: true }).waitFor();
  const updatedRemote = uploads.files.get(remotePath);
  assert.deepEqual(updatedRemote.data, approved);
  assert.equal(updatedRemote.attrs.mode & 0o777, 0o640);
  assert.equal(updatedRemote.attrs.uid, 42);
  assert.equal(updatedRemote.attrs.gid, 9);
  await close(uploaded);

  const identical = await openQueue(remote, '다운로드');
  await item(identical).getByText('SHA-256이 같습니다.', { exact: true }).waitFor();
  assert.equal(await review.count(), 0);
  await close(identical);

  const approvedDownload = Buffer.from('approved remote version');
  updatedRemote.data = approvedDownload;
  updatedRemote.attrs.size = approvedDownload.length;
  const downloaded = await openQueue(remote, '다운로드');
  await review.getByText(localPath, { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(localPath), approved);
  await confirmation.fill('PROD');
  await replace.click();
  await item(downloaded).getByText('완료', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(localPath), approvedDownload);
  assert.equal(fs.readdirSync(folder).some(filename => /^\.stackport-(download|sync)-/.test(filename)), false);
  await close(downloaded);

  const opened = await command('open_sftp', { profile, confirmation: 'PROD', authentication });
  try {
    fs.writeFileSync(localPath, approved);
    const comparison = await command('preview_sftp_overwrite', {
      id: opened.id, input: { kind: 'upload', source: localPath, directory: { kind: 'token', value: opened.directory.location }, filename: name },
    });
    assert.equal(comparison.status, 'review');
    const overwrite = confirmation => page.evaluate(({ id, token, confirmation }) => {
      const native = window.__TAURI_INTERNALS__;
      const progress = native.transformCallback(() => {});
      return native.invoke('overwrite_sftp_file', { id, token, confirmation, progress: `__CHANNEL__:${progress}` });
    }, { id: opened.id, token: comparison.token, confirmation });
    await assert.rejects(overwrite(''), /PROD/);
    assert.deepEqual(uploads.files.get(remotePath).data, approvedDownload);
    assert.equal((await overwrite('PROD')).status, 'saved');
    await assert.rejects(overwrite('PROD'), /만료|이미 사용/);
    assert.deepEqual(uploads.files.get(remotePath).data, approved);
    const audit = await command('list_audit_events', { before: null });
    const overwrites = audit.events.filter(event => event.operation === 'sftp.overwrite' && event.profile_id === profile.id);
    assert.ok(overwrites.some(event => event.environment === 'PROD' && event.outcome === 'succeeded'));
    assert.ok(overwrites.some(event => event.environment === 'PROD' && event.outcome === 'failed'));
  } finally {
    await command('close_sftp', { id: opened.id });
  }
}

async function verifySftpDraftRecovery(command, server, profile) {
  const fileName = '복구할 원격 파일.txt';
  const remotePath = `/home/stackport/${fileName}`;
  const original = Buffer.from('\uFEFForiginal\r\n');
  const changed = Buffer.from('\uFEFFmodified\r\n');
  const first = '합성 미저장 원격 초안 48319\n';
  const latest = '초안 편집 계속 79124\n';
  const sidecar = path.join(process.env.STACKPORT_DATA_DIR, 'workspace.sftp-recovery.sqlite');
  const attributes = { ...file('').attrs, size: original.length };
  server.uploads.files.set(remotePath, { data: original, attrs: attributes });
  const recovery = page => page.getByRole('dialog', { name: 'SFTP 초안 복구', exact: true });
  const editor = page => page.getByRole('dialog', { name: '원격 텍스트 편집', exact: true });
  const text = page => editor(page).getByLabel('파일 내용', { exact: true });
  const openButton = page => page.getByRole('button', { name: /^SFTP 초안 복구(?: \(\d+\))?$/ });
  const preview = page => recovery(page).getByRole('button', { name: `${remotePath} 초안 보기`, exact: true });
  const restore = page => recovery(page).getByRole('button', { name: '원격 편집기로 열기', exact: true });
  const mode = page => recovery(page).getByLabel('미저장 SFTP 초안 자동 복구', { exact: true });
  const remote = page => page.getByRole('region', { name: '원격 파일', exact: true });
  async function openFiles(page) {
    await page.getByRole('button', { name: '파일 탐색', exact: true }).click();
    await page.getByRole('region', { name: '파일 탐색', exact: true }).waitFor();
  }
  async function connect(page, invoke) {
    await openFiles(page);
    if ((await invoke('get_workspace_resume')).state?.sftp_selection) {
      await page.getByRole('button', { name: 'SFTP 다시 연결', exact: true }).click();
    }
    await page.getByRole('button', { name: 'SSH 호스트 키 확인', exact: true }).click();
    await page.getByLabel('SSH 암호', { exact: true }).fill(password);
    await page.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await page.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await remote(page).getByRole('button', { name: `${fileName} 편집`, exact: true }).waitFor();
  }
  async function show(page) {
    await openButton(page).click();
    await preview(page).click();
    return recovery(page).getByLabel('보관된 파일 내용', { exact: true });
  }
  async function waitDraft(invoke, expected) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const [entry] = await invoke('list_sftp_recovery');
      if (entry) {
        const draft = await invoke('read_sftp_recovery', { id: entry.id, stamp: entry.stamp }).catch(() => null);
        if (draft?.text === expected) return entry;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('SFTP draft checkpoint was not saved.');
  }

  await withSecondDesktopInstance(root, async (invoke, page) => {
    await connect(page, invoke);
    await remote(page).getByRole('button', { name: `${fileName} 편집`, exact: true }).click();
    await text(page).fill(first);
    assert.equal((await invoke('sftp_recovery_status')).enabled, false);
    assert.equal(fs.existsSync(sidecar), false);
    await editor(page).getByRole('button', { name: '닫기', exact: true }).last().click();
    await editor(page).getByRole('button', { name: '변경 버리기', exact: true }).click();
    await editor(page).waitFor({ state: 'detached' });
    await openButton(page).click();
    await mode(page).click();
    await recovery(page).getByRole('button', { name: '닫기', exact: true }).click();
    assert.equal((await invoke('sftp_recovery_status')).enabled, true);
    await remote(page).getByRole('button', { name: `${fileName} 편집`, exact: true }).click();
    await text(page).fill(first);
    for (const client of server.clients) client.end();
    await waitDraft(invoke, first);
    const stored = fs.readFileSync(sidecar);
    assert.equal(stored.includes(Buffer.from(first)) || stored.includes(Buffer.from(remotePath)), false);
    assert.deepEqual(server.uploads.files.get(remotePath).data, original);
  });

  await withSecondDesktopInstance(root, async (invoke, page, pid) => {
    const entry = await waitDraft(invoke, first);
    const attempts = server.stats.passwords;
    await page.keyboard.press('Control+Shift+P');
    const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
    await palette.getByRole('combobox', { name: '명령 검색' }).fill('SFTP 초안 복구');
    await palette.getByRole('option', { name: /SFTP 초안 복구/ }).click();
    await preview(page).click();
    assert.equal(await recovery(page).getByLabel('보관된 파일 내용').inputValue(), first);
    assert.equal(await restore(page).isDisabled(), true);
    const exported = path.join(root, '내보낸 SFTP 초안.txt');
    await recovery(page).getByLabel('새 로컬 초안 파일 경로').fill(exported);
    await recovery(page).getByRole('button', { name: '로컬에 저장', exact: true }).click();
    await recovery(page).getByRole('status').getByText(/로컬 초안을 저장했습니다/).waitFor();
    assert.deepEqual(fs.readFileSync(exported), Buffer.from('\uFEFF' + first.replaceAll('\n', '\r\n')));
    assert.equal(server.stats.passwords, attempts);
    await recovery(page).getByRole('button', { name: '닫기', exact: true }).click();

    const quick = await invoke('open_direct_sftp', {
      host: profile.host, port: profile.port, username: profile.username,
      authentication: { kind: 'password', password },
    });
    await assert.rejects(invoke('recover_sftp_editor', { connection: quick.id, id: entry.id, stamp: entry.stamp }), /편집했던 SFTP 연결/);
    await invoke('close_sftp', { id: quick.id });
    await connect(page, invoke);
    server.uploads.files.set(remotePath, { data: changed, attrs: attributes });
    assert.equal(await (await show(page)).inputValue(), first);
    await restore(page).click();
    await recovery(page).getByRole('alert').getByText(/원격 파일이 변경되었습니다/).waitFor();
    assert.deepEqual(server.uploads.files.get(remotePath).data, changed);
    server.uploads.files.set(remotePath, { data: original, attrs: attributes });
    await restore(page).click();
    await editor(page).getByRole('status').getByText(/보관된 초안을 열었습니다/).waitFor();
    assert.equal(await text(page).inputValue(), first);
    assert.deepEqual(server.uploads.files.get(remotePath).data, original);
    await text(page).fill(latest);
    requestClose(pid);
    const close = editor(page).getByRole('button', { name: '초안 보관 후 앱 종료', exact: true });
    await Promise.all([page.waitForEvent('close'), close.click()]);
  });

  await withSecondDesktopInstance(root, async (invoke, page) => {
    await waitDraft(invoke, latest);
    assert.equal((await invoke('list_sftp_recovery')).length, 1);
    await connect(page, invoke);
    assert.equal(await (await show(page)).inputValue(), latest);
    await restore(page).click();
    assert.equal(await text(page).inputValue(), latest);
    const save = editor(page).getByRole('button', { name: '저장', exact: true });
    assert.equal(await save.isDisabled(), true);
    await editor(page).getByLabel('운영 환경 저장 확인').fill('PROD');
    await save.click();
    await editor(page).waitFor({ state: 'detached' });
    assert.deepEqual(server.uploads.files.get(remotePath).data, Buffer.from('\uFEFF' + latest.replaceAll('\n', '\r\n')));
    assert.deepEqual(await invoke('list_sftp_recovery'), []);

    await remote(page).getByRole('button', { name: `${fileName} 편집`, exact: true }).click();
    await text(page).fill(first);
    const old = await waitDraft(invoke, first);
    await text(page).fill(latest + '새 변경\n');
    const current = await waitDraft(invoke, latest + '새 변경\n');
    assert.equal(old.id, current.id);
    assert.notEqual(old.stamp, current.stamp);
    assert.equal(await invoke('discard_sftp_recovery', { id: old.id, stamp: old.stamp }), false);
    await editor(page).getByRole('button', { name: '닫기', exact: true }).last().click();
    await editor(page).getByRole('button', { name: '변경 버리기', exact: true }).click();
    await editor(page).waitFor({ state: 'detached' });
    assert.deepEqual(await invoke('list_sftp_recovery'), []);

    await openButton(page).click();
    await mode(page).click();
    await recovery(page).getByRole('button', { name: '닫기', exact: true }).click();
  });
  assert.equal((await command('sftp_recovery_status')).enabled, false);
}

async function verifySshGroup(page, command, development, developmentKey, identity) {
  const productionKey = makeHost();
  const production = await startHost(productionKey, identity);
  try {
    const { id: projectId } = await command('create_project', { name: 'SSH 그룹 검증' });
    const create = (name, server, environment, host = '127.0.0.1') => command('create_ssh_profile', { projectId, input: {
      name, host, port: server.port, username: 'stackport', environment,
    } });
    const skip = await create('01 건너뛸 서버', development, 'DEV', 'localhost');
    const dev = await create('02 개발 서버', development, 'DEV');
    const prod = await create('03 운영 서버', production, 'PROD');
    await command('write_workspace_group', { projectId, write: { kind: 'create', name: '서비스 점검' } });
    const [group] = await command('list_workspace_groups', { projectId });
    for (const item of [skip, dev, prod]) {
      await command('change_workspace_group_memberships', { projectId, target: { kind: 'ssh', profile_id: item.id },
        addTo: [group.id], removeFrom: [], sessionId: null });
    }

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
    const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
    const action = name => explorer.getByRole('button', { name, exact: true });
    await action('여러 연결 선택').click();
    for (const item of [skip, dev, prod]) await explorer.getByRole('checkbox', { name: `SSH ${item.name} 선택`, exact: true }).check();
    await action('SSH 그룹 접속').click();

    const dialog = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
    const sshButton = name => dialog.getByRole('button', { name, exact: true });
    const tabList = page.getByRole('tablist', { name: '터미널 목록', exact: true });
    const credential = dialog.getByLabel('SSH 암호', { exact: true });
    const linkedFiles = dialog.getByLabel('파일 탐색 함께 열기', { exact: true });
    const plan = page.getByRole('dialog', { name: 'SSH 접속 순서', exact: true });
    const edit = () => sshButton('접속 순서').click();
    const planButton = name => plan.getByRole('button', { name, exact: true });
    const after = profile => plan.getByRole('combobox', { name: `${profile.name} 선행 연결`, exact: true });
    const remember = plan.getByRole('checkbox', { name: '이 조합의 순서 기억', exact: true });
    async function step(index, profile) {
      await dialog.getByText(`SSH 그룹 접속 ${index} / 3`, { exact: true }).waitFor();
      await dialog.getByText(profile.name, { exact: true }).waitFor();
      assert.equal(await dialog.getByLabel('호스트 또는 IP', { exact: true }).inputValue(), profile.host);
      assert.equal(await dialog.getByLabel('포트', { exact: true }).inputValue(), String(profile.port));
    }
    async function trust(fingerprint) {
      await sshButton('지문 확인').click();
      await dialog.getByText(fingerprint, { exact: true }).waitFor();
      await dialog.getByRole('radio').check();
      await sshButton('지문을 확인하고 신뢰').click();
      await credential.waitFor();
    }

    await step(1, skip);
    await edit();
    await after(prod).selectOption(dev.id);
    assert.ok(await planButton(`${prod.name} 위로 이동`).isDisabled());
    await planButton('적용').click();
    await sshButton('이 연결 건너뛰기').click();
    await step(2, dev);
    assert.equal(development.stats.passwords, 0);
    assert.equal(await linkedFiles.isChecked(), true);
    await trust(developmentKey.fingerprint);
    await credential.fill(password);
    await sshButton('연결').click();

    await step(3, prod);
    assert.equal(await credential.count(), 0);
    assert.equal(await linkedFiles.isChecked(), true);
    await sshButton('경유 서버 사용').click();
    await page.getByRole('dialog', { name: '경유 서버로 SSH 터미널 연결', exact: true })
      .getByRole('button', { name: '경유 연결 닫기', exact: true }).click();
    await step(3, prod);
    await trust(productionKey.fingerprint);
    assert.equal(await credential.inputValue(), '');
    assert.equal(production.stats.passwords, 0);
    await credential.fill(password);
    assert.equal(await sshButton('연결').isDisabled(), true);
    await dialog.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await sshButton('연결').click();
    await dialog.waitFor({ state: 'detached' });
    await tabList.getByRole('tab', { name: new RegExp(`127\\.0\\.0\\.1:${development.port}$`) }).waitFor();
    await tabList.getByRole('tab', { name: new RegExp(`127\\.0\\.0\\.1:${production.port}$`) }).waitFor();
    const remote = page.getByRole('region', { name: '원격 파일', exact: true });
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(development.stats.subsystem, 1);
    assert.equal(production.stats.subsystem, 1);
    const summary = page.getByText('SSH 그룹 접속 결과 · 3개 중 2개 탭 열림', { exact: true });
    await summary.click();
    const results = page.getByRole('list', { name: '그룹 연결 결과', exact: true });
    await results.getByText('건너뜀', { exact: true }).waitFor();
    assert.equal(await results.getByText('탭 열림', { exact: true }).count(), 2);
    await require('./terminal-ssh-batch-group.cjs')({ page, development, production, remote, tabList });

    const noneOpened = page.getByText('SSH 그룹 접속 결과 · 3개 중 0개 탭 열림', { exact: true });
    async function reopen(first) {
      await action('서비스 점검 SSH 그룹 접속').click();
      await step(1, first);
    }
    async function stopGroup() {
      await sshButton('그룹 접속 중단').click();
      await dialog.waitFor({ state: 'detached' });
      await noneOpened.waitFor();
    }
    await reopen(skip);
    await stopGroup();

    await reopen(skip);
    await edit();
    assert.equal(await after(prod).inputValue(), '');
    await planButton(`${skip.name} 아래로 이동`).click();
    await remember.check();
    await planButton('취소').click();
    await step(1, skip);
    await edit();
    assert.equal(await remember.isChecked(), false);
    assert.ok(await planButton(`${skip.name} 위로 이동`).isDisabled());
    for (let i = 0; i < 2; i++) await planButton(`${prod.name} 위로 이동`).click();
    await after(skip).selectOption(prod.id);
    assert.ok(await planButton(`${prod.name} 아래로 이동`).isDisabled());
    await remember.check();
    await planButton('적용').click();
    await step(1, prod);
    await sshButton('이 연결 건너뛰기').click();
    await step(3, dev);
    await sshButton('지문 확인').click();
    await credential.waitFor();
    await stopGroup();

    await reopen(prod);
    await edit();
    assert.ok(await remember.isChecked());
    assert.equal(await after(skip).inputValue(), prod.id);
    await after(dev).selectOption(skip.id);
    const screenshot = process.env.STACKPORT_TEST_SFTP_DIRECTORY_SCREENSHOT;
    if (screenshot) await plan.screenshot({ path: path.join(path.dirname(screenshot), 'ssh-group-plan.png') });
    await page.setViewportSize({ width: 365, height: 410 });
    await after(dev).scrollIntoViewIfNeeded();
    assert.ok(await plan.evaluate(element => element.scrollWidth <= element.clientWidth &&
      element.querySelector('ol').scrollWidth <= element.querySelector('ol').clientWidth));
    assert.ok(await planButton('적용').evaluate(button => button.getBoundingClientRect().bottom <= innerHeight));
    if (screenshot) await plan.screenshot({ path: path.join(path.dirname(screenshot), 'ssh-group-compact.png') });
    await page.setViewportSize({ width: 1440, height: 900 });
    await planButton('적용').click();
    await step(1, prod);
    await sshButton('이 연결 건너뛰기').click();
    await noneOpened.click();
    await results.getByRole('listitem').filter({ hasText: prod.name }).getByText('건너뜀', { exact: true }).waitFor();
    assert.equal(await results.getByText('선행 연결 건너뜀', { exact: true }).count(), 2);

    await reopen(prod);
    await edit();
    await planButton('기본 순서').click();
    assert.equal(await after(dev).inputValue(), '');
    await remember.uncheck();
    await planButton('적용').click();
    await step(1, skip);
    await stopGroup();
    await reopen(skip);
    assert.equal(await dialog.getByText('저장한 순서', { exact: true }).count(), 0);
    await sshButton('이 연결 건너뛰기').click();
    await step(2, dev);
    await stopGroup();
    assert.equal(await tabList.getByRole('tab').count(), 2);
    assert.equal(development.stats.passwords, 1);
    assert.equal(production.stats.passwords, 1);
    for (const server of [production, development]) {
      page.once('dialog', confirmation => confirmation.accept());
      await page.getByRole('button', { name: new RegExp(`:${server.port} 터미널 닫기$`) }).click();
    }
    await tabList.waitFor({ state: 'detached' });
  } finally {
    await production.close();
  }
}

async function verifySavedSshPassword(page, command, profile, server, identity, fingerprint) {
  const reference = { profileId: profile.id, revision: profile.revision };
  const status = (reviewed = fingerprint) => command('ssh_credential_status', { ...reference, fingerprint: reviewed });
  const authentication = { kind: 'password', password };
  const remember = { mode: 'remember', fingerprint };
  const saved = { mode: 'saved', fingerprint };
  const withPassword = { profile, confirmation: 'PROD', authentication, passwordChoice: remember, rows: 24, cols: 80 };
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  const savedToggle = '저장한 암호 사용';
  const openDialog = () => page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
  const closeTerminal = async () => {
    page.once('dialog', confirm => confirm.accept());
    await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
  };
  const closeFiles = workspace.getByRole('button', { name: 'SFTP 연결 끊기' });
  const noCredential = { supported: true, stored: false, usable: false };

  try {
    assert.deepEqual(await status(), noCredential);
    await assert.rejects(command('open_saved_native_ssh_terminal', { ...withPassword, confirmation: '' }), /PROD/);
    assert.equal(server.stats.passwords, 0);
    await assert.rejects(command('open_saved_native_ssh_terminal', {
      ...withPassword, authentication: { kind: 'password', password: 'incorrect-fixture-password' },
    }), /인증을 거부/);
    assert.deepEqual(await status(), noCredential);
    assert.equal(server.stats.passwords, 1);

    await openDialog();
    await ssh.getByRole('button', { name: '지문 확인' }).click();
    await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    await ssh.getByLabel('연결 성공 후 Windows에 암호 저장').check();
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await ssh.getByRole('button', { name: '연결', exact: true }).click();
    await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.deepEqual(await status(), { supported: true, stored: true, usable: true });
    assert.equal(server.stats.passwords, 2);
    assert.equal(server.stats.subsystem, 1);
    await closeTerminal();
    await closeFiles.waitFor({ state: 'detached' });

    await withSecondDesktopInstance(root, async invoke => {
      const session = await invoke('open_sftp', { profile, confirmation: 'PROD', passwordChoice: saved });
      try {
        assert.equal(session.directory.path, '/home/stackport');
        assert.doesNotMatch(JSON.stringify(session), /fixture-sftp-password/);
      } finally {
        await invoke('close_sftp', { id: session.id });
      }
    });
    await page.getByRole('button', { name: '파일 탐색', exact: true }).click();
    await workspace.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
    await workspace.getByLabel(savedToggle, { exact: true }).check();
    assert.equal(await workspace.getByLabel('SSH 암호', { exact: true }).count(), 0);
    await workspace.getByLabel('운영 환경 확인').fill('PROD');
    await workspace.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    await closeFiles.click();
    await closeFiles.waitFor({ state: 'detached' });
    assert.equal(server.stats.passwords, 4);
    assert.equal(server.stats.subsystem, 3);

    await openDialog();
    await ssh.getByLabel('파일 탐색 함께 열기').uncheck();
    await ssh.getByLabel('SSH 인증 방식').selectOption('profile_password');
    await ssh.getByRole('button', { name: '지문 확인' }).click();
    await ssh.getByLabel(savedToggle, { exact: true }).check();
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await ssh.getByRole('button', { name: '연결', exact: true }).click();
    await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
    assert.equal(server.stats.passwords, 5);
    assert.equal(server.stats.subsystem, 3);
    await closeTerminal();

    await server.close();
    const key = makeHost();
    const replacement = await startHost(key, identity, profile.port);
    try {
      await assert.rejects(command('open_sftp', { profile, confirmation: 'PROD', passwordChoice: saved }), /호스트 키/);
      const review = await command('reinspect_ssh_host', { host: profile.host, port: profile.port });
      assert.equal(review.status, 'replacement');
      await command('trust_ssh_host', { token: review.token, fingerprint: key.fingerprint, confirmation: '교체' });
      await assert.rejects(status(), /호스트 키가 변경/);
      assert.deepEqual(await status(key.fingerprint), { supported: true, stored: true, usable: false });
      await assert.rejects(command('open_sftp', {
        profile, confirmation: 'PROD', passwordChoice: { mode: 'saved', fingerprint: key.fingerprint },
      }), /저장된 암호가 없습니다/);
      assert.equal(replacement.stats.passwords, 0);
      await page.getByRole('button', { name: '파일 탐색', exact: true }).click();
      await workspace.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
      await workspace.getByRole('button', { name: '저장한 암호 삭제' }).click();
      await workspace.getByText('저장한 암호를 삭제했습니다.', { exact: true }).waitFor();
      assert.deepEqual(await status(key.fingerprint), noCredential);
      await workspace.getByLabel('SSH 암호', { exact: true }).fill(password);
      await workspace.getByLabel('연결 성공 후 Windows에 암호 저장').check();
      await workspace.getByLabel('운영 환경 확인').fill('PROD');
      await workspace.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
      await remote.getByText('대시보드.txt', { exact: true }).waitFor();
      assert.equal(replacement.stats.passwords, 1);
      assert.deepEqual(await status(key.fingerprint), { supported: true, stored: true, usable: true });
      await closeFiles.click();
      await closeFiles.waitFor({ state: 'detached' });
    } finally {
      await replacement.close();
    }
    const audit = await command('list_audit_events', { before: null });
    assert.equal(audit.events.filter(event => event.operation === 'ssh.credential.save').length, 2);
    assert.equal(audit.events.filter(event => event.operation === 'ssh.credential.delete').length, 1);
    assert.doesNotMatch(JSON.stringify(audit), /fixture-sftp-password/);
  } finally {
    const { keys: [key] } = await command('inspect_ssh_host', { host: profile.host, port: profile.port });
    if (key && (await status(key.fingerprint)).stored) await command('forget_ssh_password', reference);
  }
}

async function withHomeResolution(server, behavior, expectedPaths, check) {
  const { passwords, subsystem } = server.stats;
  const requests = [];
  server.uploads.homeResolution = { ...behavior, requests, reads: 0, closes: 0 };
  server.uploads.denyHomeListing = behavior.denyListing;
  try {
    await check();
    assert.deepEqual(requests, expectedPaths, 'Only initial home resolution may retry REALPATH with an empty path.');
    if (behavior.failRead || behavior.failClose) assert.equal(server.uploads.homeResolution.closes, 1);
    assert.equal(server.stats.passwords - passwords, 1);
    assert.equal(server.stats.subsystem - subsystem, 1);
  } finally {
    delete server.uploads.homeResolution;
    delete server.uploads.denyHomeListing;
  }
}

async function verifyInitialDirectoryRecovery(page, command, profile, server) {
  const args = { profile, confirmation: 'PROD', authentication: { kind: 'password', password } };
  const home = '/home/stackport';
  const documents = home + '/문서';
  const propertyRequests = [];
  await withHomeResolution(server, { propertyRequests, denyLink: true, missingTypeBits: true }, ['.', home, home], async () => {
    const session = await command('open_sftp', args);
    const parent = session.directory.location;
    const inspect = location => command('sftp_entry_properties', { id: session.id, parent, location });
    const location = name => session.directory.entries.find(entry => entry.name === name).location;
    try {
      const start = propertyRequests.length;
      for (const tail of ['..', '문서/보고서.txt', '문서\\보고서.txt']) {
        await assert.rejects(inspect(Buffer.from(home + '/' + tail).toString('base64url')), /현재 원격 폴더/);
      }
      assert.equal(propertyRequests.length, start, 'Non-child locations must be rejected before a server request.');
      server.uploads.aliases.set(home, '/home');
      await assert.rejects(inspect(location('문서')), /폴더 경로가 바뀌었습니다/);
      assert.deepEqual(propertyRequests.slice(start), [['REALPATH', home]]);
      server.uploads.aliases.delete(home);
      const link = await inspect(location('알려진 링크'));
      assert.equal(link.entry.kind, 'symlink');
      assert.equal(link.link_target, null);
      assert.match(link.link_error, /READLINK.*지원하지 않습니다/);
      assert.doesNotMatch(link.link_error, /private|denied-target/);
      assert.deepEqual(propertyRequests.slice(start + 1), [
        ['REALPATH', home], ['LSTAT', home + '/알려진 링크'], ['READLINK', home + '/알려진 링크'],
      ]);
    } finally {
      server.uploads.aliases.delete(home);
      await command('close_sftp', { id: session.id });
    }
  });
  await withHomeResolution(server, { dotError: code.NO_SUCH_FILE }, ['.', '', documents, home, '/missing'], async () => {
    const session = await command('open_sftp', args);
    try {
      assert.equal(session.initial_directory_error, undefined);
      assert.equal(session.directory.path, home);
      const list = path => command('list_sftp_directory', { id: session.id, path });
      const child = session.directory.entries.find(entry => entry.name === '문서');
      const directory = await list({ kind: 'token', value: child.location });
      assert.equal(directory.path, documents);
      assert.equal((await list({ kind: 'token', value: directory.parent })).location, session.directory.location);
      await assert.rejects(list({ kind: 'text', value: '/missing' }), /경로가 없거나/);
    } finally {
      await command('close_sftp', { id: session.id });
    }
  });

  await withHomeResolution(server, { dotError: code.FAILURE }, ['.', ''], async () => {
    const report = await command('test_ssh_connection', {
      target: { kind: 'saved', profile, confirmation: args.confirmation }, access: 'sftp', authentication: args.authentication,
    });
    assert.deepEqual(report.steps.at(-1), { phase: 'directory', status: 'passed' });
  });

  for (const [behavior, paths, expected] of [
    [{ dotError: code.OP_UNSUPPORTED, emptyError: code.OP_UNSUPPORTED }, ['.', '', documents], /요청을 지원하지 않습니다/],
    [{ dotError: code.OP_UNSUPPORTED, emptyError: code.NO_SUCH_FILE }, ['.', '', documents], /요청을 지원하지 않습니다/],
    [{ dotError: code.FAILURE, emptyError: code.PERMISSION_DENIED }, ['.', '', documents], /접근을 거부/],
    [{ invalid: true }, ['.', documents], /올바른 원격 경로를 반환하지 않았습니다/],
    [{ dotError: code.PERMISSION_DENIED }, ['.', documents], /접근을 거부/],
    [{ denyListing: true }, ['.', documents], /접근을 거부/],
    [{ failRead: true }, ['.', documents], /\(READDIR\).*접근을 거부/],
    [{ failClose: true }, ['.', documents], /\(CLOSE\).*완료하지 못했습니다/],
  ]) {
    await withHomeResolution(server, behavior, paths, async () => {
      const session = await command('open_sftp', args);
      try {
        assert.equal(session.directory, null);
        assert.match(session.initial_directory_error, expected);
        const request = behavior.denyListing ? 'OPENDIR' : behavior.failRead ? 'READDIR' : behavior.failClose ? 'CLOSE' : 'REALPATH';
        assert.equal(session.diagnostic.component, '파일 전용 SFTP');
        assert.equal(session.diagnostic.recorded, true);
        assert.equal(session.diagnostic.steps.at(-1).failure.code, 'SFTP_DIRECTORY_FAILED');
        assert.ok(session.diagnostic.steps.at(-1).phase.endsWith('(' + request + ')'));
        assert.equal((await command('diagnostic_journal')).entries[0].id, session.diagnostic.id);
        assert.doesNotMatch(session.initial_directory_error, /private|fixture-sftp-password/);
        if (!behavior.failRead && !behavior.failClose) {
          assert.match(session.initial_directory_error, behavior.denyListing ? /\(OPENDIR\)/ : /\(REALPATH\)/);
        }
        const directory = await command('list_sftp_directory', { id: session.id, path: { kind: 'text', value: documents } });
        assert.deepEqual(directory.entries.map(entry => entry.name), ['보고서.txt']);
      } finally {
        await command('close_sftp', { id: session.id });
      }
    });
  }

  const before = { ...server.stats };
  server.uploads.denyHomeListing = true;
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  await page.getByRole('button', { name: '화면 분할', exact: true, pressed: true }).click();
  await page.getByRole('navigation', { name: '작업 도구' }).getByRole('button', { name: '데이터베이스', exact: true }).click();
  await workspace.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
  await ssh.getByRole('button', { name: '지문 확인' }).click();
  await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
  await ssh.getByRole('button', { name: '연결', exact: true }).click();
  await page.locator('[role=tabpanel]:visible .xterm-rows').getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await workspace.getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  const warning = remote.getByRole('alert').getByText(/시작 폴더.*접근을 거부/);
  await warning.waitFor();
  const recordButton = workspace.getByRole('button', { name: '진단 기록 보기', exact: true });
  await recordButton.click();
  const journal = page.getByRole('dialog', { name: '진단 기록', exact: true });
  const detail = journal.getByRole('region', { name: '진단 상세' });
  await detail.getByText('시작 폴더 열기 (OPENDIR)', { exact: true }).waitFor();
  await detail.getByText('SFTP_DIRECTORY_FAILED', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await journal.waitFor({ state: 'detached' });
  assert.equal(await remote.getByRole('table').count(), 0);
  const address = remote.getByLabel('원격 파일 경로');
  await remote.getByText('SFTP 인증 완료', { exact: true }).waitFor();
  await remote.screenshot({ path: path.join(root, 'sftp-home-recovery.png') });
  await remote.getByRole('button', { name: '다른 경로 입력' }).click();
  assert.equal(await address.evaluate(input => document.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length), true);
  await address.fill('/home/stackport/문서');
  await address.press('Enter');
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  await warning.waitFor({ state: 'detached' });
  await recordButton.waitFor({ state: 'detached' });
  assert.equal(await remote.getByRole('button', { name: '다른 경로 입력' }).count(), 0);
  assert.equal(server.stats.passwords - before.passwords, 1);
  assert.equal(server.stats.subsystem - before.subsystem, 1);

  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
  await workspace.getByRole('button', { name: 'SFTP 연결 끊기' }).waitFor({ state: 'detached' });
  server.uploads.denyHomeListing = false;
}

async function verifyLinkedSftp(page, command, profile, server, keyFile) {
  const authentication = { kind: 'password', password };
  await assert.rejects(command('open_saved_native_ssh_terminal', { profile, confirmation: '', authentication, rows: 24, cols: 80 }), /PROD/);
  assert.equal(server.stats.passwords, 0);
  const remote = page.getByRole('region', { name: '원격 파일', exact: true });
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  const input = page.locator('[role=tabpanel]:visible .xterm-helper-textarea');
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  const connect = ssh.getByRole('button', { name: '연결', exact: true });
  const open = async method => {
    await page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
    assert.equal(await ssh.getByLabel('파일 탐색 함께 열기').isChecked(), true);
    await ssh.getByRole('button', { name: '지문 확인' }).click();
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    if (method === 'password') await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    else {
      await ssh.getByLabel('SSH 인증 방식').selectOption('private_key');
      await ssh.getByLabel('개인 키 파일 경로').fill(keyFile);
      await ssh.getByLabel('개인 키 암호 (선택)').fill(passphrase);
    }
    await connect.click();
    await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  };
  const closeTerminal = async () => {
    page.once('dialog', confirm => confirm.accept());
    await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
    await workspace.getByRole('button', { name: 'SFTP 연결 끊기' }).waitFor({ state: 'detached' });
  };
  const retry = workspace.getByRole('button', { name: 'SSH 세션의 SFTP 다시 열기' });
  async function linkedFailure(...codes) {
    const { entries: [entry] } = await command('diagnostic_journal');
    assert.equal(entry.component, 'SSH 연동 SFTP');
    assert.deepEqual(entry.steps.map(step => step.failure?.code), codes);
    assert.doesNotMatch(JSON.stringify(entry), /home\/stackport|fixture-sftp-password|127\.0\.0\.1/);
    return entry;
  }
  server.stats.rejectSftp = true;
  await open('password');
  await workspace.getByRole('alert').getByText(/서브시스템 요청을 거부.*별도 SFTP 연결에 실패/).waitFor();
  const failure = await linkedFailure('SFTP_SUBSYSTEM_FAILED', 'SFTP_RECONNECT_FAILED');
  await workspace.getByRole('button', { name: '진단 기록 보기', exact: true }).click();
  const journal = page.getByRole('dialog', { name: '진단 기록', exact: true });
  const detail = journal.getByRole('region', { name: '진단 상세' });
  await detail.getByText(failure.id, { exact: true }).waitFor();
  await detail.getByText('별도 SFTP 연결', { exact: true }).waitFor();
  await journal.screenshot({ path: path.join(root, 'sftp-linked-diagnostic.png') });
  await page.keyboard.press('Escape');
  await journal.waitFor({ state: 'detached' });
  assert.equal(await workspace.getByRole('button', { name: '별도 SFTP 연결' }).count(), 1);
  assert.equal(server.stats.passwords, 2, 'An automatic fallback must attempt a second transport only once.');
  await input.focus();
  await page.keyboard.press('Enter');
  await shell.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
  server.stats.rejectSftp = false;
  server.stats.dropSftp = true;
  await retry.click();
  await workspace.getByRole('alert').getByText(/서브시스템은 승인되었지만 프로토콜을 시작하지 못했습니다/).waitFor();
  await linkedFailure('SFTP_PROTOCOL_FAILED');
  server.stats.dropSftp = false;
  server.stats.stallSftp = true;
  await retry.click();
  await workspace.getByRole('alert').getByText(/서브시스템 승인 응답 시간이 초과되었습니다/).waitFor({ timeout: 26000 });
  const timeout = await linkedFailure('SFTP_TIMEOUT');
  assert.equal(timeout.steps[0].phase, 'SFTP 서브시스템');
  for (let attempts = 0; attempts < 40 && !server.stats.stalledSftpClosed; attempts++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(server.stats.stalledSftpClosed, true, 'The timed-out channel must close while the SSH shell remains connected.');
  server.stats.stallSftp = false;
  await retry.click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(server.stats.passwords, 2);
  assert.equal(server.stats.subsystem, 5);

  const name = '함께 연 파일.txt';
  const filePath = `/home/stackport/${name}`;
  const original = Buffer.from('이전 값');
  server.uploads.files.set(filePath, { data: original, attrs: { ...file('').attrs, size: original.length } });
  await remote.getByRole('button', { name: '원격 파일 새로고침' }).click();
  const edit = remote.getByRole('button', { name: `${name} 편집`, exact: true });
  const editor = page.getByRole('dialog', { name: '원격 텍스트 편집' });
  await edit.click();
  const text = editor.getByLabel('파일 내용');
  await text.fill('새 값');
  await editor.getByLabel('운영 환경 저장 확인').fill('PROD');
  await editor.getByRole('button', { name: '저장', exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  await edit.click();
  await text.waitFor();
  assert.equal(await text.inputValue(), '새 값');
  await editor.getByRole('button', { name: '닫기', exact: true }).last().click();
  await editor.waitFor({ state: 'detached' });

  await workspace.getByRole('button', { name: 'SFTP 연결 끊기' }).click();
  await retry.waitFor();
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await retry.click();
  await remote.getByText(name, { exact: true }).waitFor();
  assert.equal(server.stats.passwords, 2);
  await closeTerminal();
  await open('private_key');
  await remote.getByText(name, { exact: true }).waitFor();
  assert.equal(server.stats.passwords, 2);
  assert.equal(server.stats.signatures, 1);
  await closeTerminal();
}

async function verifySeparateSftp(page, command, server) {
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  const separate = page.getByRole('dialog', { name: '별도 SFTP 연결', exact: true });
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  const openSeparate = workspace.getByRole('button', { name: '별도 SFTP 연결', exact: true });
  const disconnect = workspace.getByRole('button', { name: 'SFTP 연결 끊기', exact: true });
  async function openTerminal(saved) {
    await page.getByRole('button', { name: saved ? 'SSH 운영 파일 서버 연결' : 'SSH 연결', exact: true }).click();
    if (!saved) {
      await ssh.getByLabel('호스트 또는 IP').fill('127.0.0.1');
      await ssh.getByLabel('포트', { exact: true }).fill(String(server.port));
      await ssh.getByLabel('사용자 이름').fill('stackport');
    }
    await ssh.getByRole('button', { name: '지문 확인' }).click();
    if (saved) await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    await ssh.getByRole('button', { name: '연결', exact: true }).click();
    await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  }
  async function closeTerminal() {
    page.once('dialog', confirmation => confirmation.accept());
    await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
    await workspace.getByText('터미널과 별도 연결', { exact: true }).waitFor({ state: 'detached' });
    for (let i = 0; server.clients.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(server.clients.size, 0, 'Closing the terminal must close both transports.');
  }
  try {
    for (const [saved, sharedFailure] of [[true, 'reject'], [false, 'drop'], [false, '']]) {
      server.stats.singleSession = !sharedFailure;
      server.stats.sharedSftpFailure = sharedFailure;
      const previous = { ...server.stats };
      await openTerminal(saved);
      await workspace.getByText('터미널과 별도 연결', { exact: true }).waitFor();
      await remote.getByText('대시보드.txt', { exact: true }).waitFor();
      assert.equal(await separate.count(), 0);
      assert.equal((server.stats.channelRejections ?? 0) - (previous.channelRejections ?? 0), sharedFailure ? 0 : 1);
      assert.equal(server.stats.sharedSftpFailures - previous.sharedSftpFailures, sharedFailure ? 1 : 0);
      assert.equal(server.stats.passwords - previous.passwords, 2);
      const subsystemAttempts = sharedFailure ? 2 : 1;
      assert.equal(server.stats.subsystem - previous.subsystem, subsystemAttempts);
      await page.locator('[role=tabpanel]:visible .xterm-helper-textarea').focus();
      await page.keyboard.press('Enter');
      await shell.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
      await disconnect.click();
      const retry = workspace.getByRole('button', { name: 'SSH 세션의 SFTP 다시 열기', exact: true });
      await retry.waitFor();
      await retry.click();
      await remote.getByText('대시보드.txt', { exact: true }).waitFor();
      assert.equal(server.stats.passwords - previous.passwords, 2);
      assert.equal(server.stats.subsystem - previous.subsystem, subsystemAttempts + 1);
      await closeTerminal();
    }

    const passwords = server.stats.passwords;
    server.stats.rejectReconnect = true;
    await openTerminal(false);
    await workspace.getByRole('alert').getByText(/별도 SFTP 연결에 실패했습니다.*인증을 거부/).waitFor();
    assert.equal(server.stats.passwords, passwords + 2);
    await openSeparate.click();
    await separate.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
    await separate.getByLabel('SSH 암호', { exact: true }).fill(password);
    await separate.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await workspace.getByText('터미널과 별도 연결', { exact: true }).waitFor();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(server.stats.passwords, passwords + 3);
    await closeTerminal();

    const terminal = await command('open_direct_native_ssh_terminal', {
      host: '127.0.0.1', port: server.port, username: 'stackport', rows: 24, cols: 80, withFiles: true,
      authentication: { kind: 'password', password },
    });
    let session;
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        session = await command('open_terminal_sftp', { terminalId: terminal.id });
        assert.equal(session.separate_transport, true);
        await command('close_sftp', { id: session.id });
        session = undefined;
      }
    } finally {
      if (session) await command('close_sftp', { id: session.id });
      await command('close_terminal', { id: terminal.id });
    }
  } finally {
    server.stats.singleSession = false;
    server.stats.sharedSftpFailure = '';
  }
}

async function verifyDirectoryInput(page, remote, active, inactive, directory, screenshot) {
  const open = remote.getByRole('button', { name: '터미널에 경로 입력', exact: true });
  const dialog = page.getByRole('dialog', { name: 'SSH 터미널에 경로 입력', exact: true });
  const address = remote.getByLabel('원격 파일 경로', { exact: true });
  const selected = await page.getByRole('tab', { selected: true }).getAttribute('aria-label');
  const tabNumber = /^SSH (\d+) /.exec(selected)?.[1];
  assert.ok(tabNumber);
  const reports = page.locator('[role=tabpanel]:visible .xterm-rows').getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true });
  const prior = await reports.count();
  const command = `cd '${directory}'`;
  const expected = Buffer.from(command + '\r');
  // Compare raw chunks on the two loopback shell channels. Never retain or print their contents.
  let received = 0;
  let matches = true;
  let otherBytes = 0;
  const onActive = chunk => {
    matches &&= chunk.equals(expected.subarray(received, received + chunk.length));
    received += chunk.length;
  };
  const onInactive = chunk => { otherBytes += chunk.length; };
  const verifyBytes = count => {
    assert.equal(otherBytes, 0, 'No input may reach the other SSH tab on the same host.');
    assert.equal(received, count, 'Unexpected byte count on the active SSH tab.');
    assert.ok(matches, 'Only the reviewed UTF-8 command and an explicit Enter are allowed.');
  };
  active.on('data', onActive);
  inactive.on('data', onInactive);
  try {
    await open.waitFor();
    if (screenshot) await page.screenshot({ path: path.join(path.dirname(screenshot), 'directory-linked.png'), fullPage: true });
    await open.click();
    await dialog.waitFor();
    await dialog.getByText(`SSH 탭 ${tabNumber}`, { exact: true }).waitFor();
    assert.ok(await dialog.locator('code').textContent() === command);
    if (screenshot) await dialog.screenshot({ path: screenshot });
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await open.evaluate(button => button === document.activeElement), true);
    verifyBytes(0);

    // A full-screen program can take over after the user opens the review.
    const screen = page.locator('[role=tabpanel]:visible .xterm-rows');
    await open.click();
    await dialog.waitFor();
    active.write('\x1b[?1049h\x1b[HSTACKPORT_ALT_BUFFER\r\n');
    await screen.getByText('STACKPORT_ALT_BUFFER', { exact: true }).waitFor();
    const insert = dialog.getByRole('button', { name: '명령 입력', exact: true });
    await insert.click();
    await dialog.getByRole('alert').getByText(/터미널에 입력할 수 없습니다/).waitFor();
    assert.equal(await insert.isDisabled(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    active.write('\x1b[?1049l');
    await screen.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
    verifyBytes(0);

    // Editing the path field alone does not change the listed directory.
    await address.fill('/home/stackport/정리');
    await open.click();
    await dialog.waitFor();
    assert.ok(await dialog.locator('code').textContent() === command, 'The preview must ignore an unsubmitted path.');
    verifyBytes(0);
    await dialog.getByRole('button', { name: '명령 입력', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('[role=tabpanel]:visible .xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    for (let i = 0; received < expected.length - 1 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await reports.count(), prior, 'Inserting a command must not execute it.');
    verifyBytes(expected.length - 1);
    await page.keyboard.press('Enter');
    await reports.nth(prior).waitFor();
    verifyBytes(expected.length);
    await address.fill(directory);
  } finally {
    active.off('data', onActive);
    inactive.off('data', onInactive);
  }
}

async function verifyPopupLinkedSftp(page, command, server) {
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const tools = page.getByRole('navigation', { name: '작업 도구' });
  const header = page.getByRole('region', { name: '빠른 터미널', exact: true });
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  const files = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = files.getByRole('region', { name: '원격 파일', exact: true });
  const listing = remote.getByText('대시보드.txt', { exact: true });
  const initial = { passwords: server.stats.passwords, channels: server.stats.subsystem };
  await button(tools, '데이터베이스').click();
  await page.keyboard.press('Control+Backquote');
  await header.waitFor();
  await button(page, 'SSH 연결').click();
  assert.ok(await ssh.getByLabel('파일 탐색 함께 열기').isChecked());
  await ssh.getByLabel('호스트 또는 IP').fill('127.0.0.1');
  await ssh.getByLabel('포트', { exact: true }).fill(String(server.port));
  await ssh.getByLabel('사용자 이름').fill('stackport');
  await button(ssh, '지문 확인').click();
  await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
  await button(ssh, '연결').click();
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await listing.waitFor();
  await files.getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  const divider = page.getByRole('separator', { name: '파일 탐색 창 크기', exact: true });
  await divider.press('ArrowRight');
  assert.equal(await divider.getAttribute('aria-valuenow'), '41');
  await page.screenshot({ path: path.join(root, 'popup-shared-sftp.png') });
  await button(header, '파일 접기').click();
  await files.waitFor({ state: 'hidden' });
  await button(page, 'SSH 원격 파일 보기').click();
  await listing.waitFor();
  const deadline = Date.now() + 12000;
  let state;
  do {
    state = (await command('get_workspace_resume')).state;
    if (state?.layout?.tool === 'workspace' && state.project_id) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(state?.terminal_selection, null, 'A temporary SSH connection must not be restored');
  assert.deepEqual(state.layout, { kind: 'tool', tool: 'workspace' });
  await button(header, '작업 공간으로 돌아가기').click();
  await tools.waitFor();
  assert.equal(await button(tools, '데이터베이스').getAttribute('aria-current'), 'page');
  await files.waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+Backquote');
  await header.waitFor();
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await listing.waitFor();
  assert.equal(await divider.getAttribute('aria-valuenow'), '41');
  await button(header, '파일 접기').click();
  await page.keyboard.press('Control+Backquote');
  await tools.waitFor();
  await page.keyboard.press('Control+Backquote');
  await header.waitFor();
  assert.equal(await files.isVisible(), false);
  await button(page, 'SSH 원격 파일 보기').click();
  await listing.waitFor();
  assert.equal(await divider.getAttribute('aria-valuenow'), '41');
  assert.equal(server.stats.passwords, initial.passwords + 1);
  assert.equal(server.stats.subsystem, initial.channels + 1);
  page.once('dialog', prompt => prompt.accept());
  await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
  await shell.waitFor({ state: 'detached' });
  await button(header, '작업 공간으로 돌아가기').click();
  await tools.waitFor();
}

async function verifyDirectLinkedSftp(page, server) {
  const passwordsBefore = server.stats.passwords;
  const subsystemsBefore = server.stats.subsystem;
  const existingClients = new Set(server.clients);
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  const shells = [];
  async function openDirect() {
    await page.getByRole('button', { name: 'SSH 연결', exact: true }).click();
    assert.equal(await ssh.getByLabel('파일 탐색 함께 열기').isChecked(), true);
    await ssh.getByLabel('호스트 또는 IP').fill('127.0.0.1');
    await ssh.getByLabel('포트', { exact: true }).fill(String(server.port));
    await ssh.getByLabel('사용자 이름').fill('stackport');
    await ssh.getByRole('button', { name: '지문 확인' }).click();
    await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    server.stats.onLinkedShell = stream => shells.push(stream);
    try {
      await ssh.getByRole('button', { name: '연결', exact: true }).click();
      await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
      await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    } finally {
      delete server.stats.onLinkedShell;
    }
    return page.getByRole('tab', { selected: true }).getAttribute('aria-label');
  }

  const first = await openDirect();
  await workspace.getByLabel('SFTP 연결 대상').getByText(`stackport@127.0.0.1:${server.port}`, { exact: true }).waitFor();
  assert.equal(server.stats.passwords - passwordsBefore, 1);
  assert.equal(server.stats.subsystem - subsystemsBefore, 1);
  assert.equal(await workspace.getByRole('button', { name: '동기화 프로필', exact: true }).count(), 0);

  await remote.getByRole('checkbox', { name: '터미널 경로 따라가기' }).check();
  await page.locator('[role=tabpanel]:visible .xterm-helper-textarea').focus();
  await page.keyboard.press('Enter');
  await shell.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport/문서');
  await remote.getByLabel('원격 파일 이름으로 찾기').fill('보고서');

  const firstClients = new Set(server.clients);
  server.stats.sharedSftpFailure = 'reject';
  const longArchive = 'production-export-'.repeat(9) + '.zip';
  downloadFixtures.set(longArchive, { data: Buffer.alloc(0) });
  let second;
  try { second = await openDirect(); }
  finally { server.stats.sharedSftpFailure = ''; downloadFixtures.delete(longArchive); }
  const secondClients = [...server.clients].filter(client => !firstClients.has(client));
  assert.equal(secondClients.length, 2);
  await workspace.getByText('터미널과 별도 연결', { exact: true }).waitFor();
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport');
  assert.equal(await remote.getByLabel('원격 파일 이름으로 찾기').inputValue(), '');
  assert.equal(shells.length, 2);
  const list = remote.getByRole('table', { name: '원격 파일 목록', exact: true });
  const archiveRow = list.getByRole('row').filter({ hasText: longArchive });
  const checkRow = async () => {
    await archiveRow.getByRole('button', { name: longArchive + ' 보관 파일 풀기', exact: true }).waitFor();
    assert.ok(await list.evaluate(table => table.parentElement.scrollWidth <= table.parentElement.clientWidth + 1),
      'Long names and file actions should fit the file pane.');
    assert.ok(await archiveRow.evaluate(row => {
      const label = row.querySelector('.files-entry span');
      const name = label.getBoundingClientRect();
      const actions = row.querySelector('.files-row-actions').getBoundingClientRect();
      return name.width > 40 && label.scrollWidth > label.clientWidth &&
        (name.right <= actions.left || name.bottom <= actions.top);
    }), 'A long archive name must leave every action accessible.');
  };
  await checkRow();
  const multi = remote.getByRole('button', { name: '여러 파일 선택', exact: true });
  await multi.click();
  await archiveRow.getByRole('checkbox').check();
  await checkRow();
  await multi.click();
  if (process.env.STACKPORT_TEST_SFTP_DIRECTORY_SCREENSHOT) {
    await remote.screenshot({ path: path.join(path.dirname(process.env.STACKPORT_TEST_SFTP_DIRECTORY_SCREENSHOT), 'files-compact.png') });
  }
  await page.setViewportSize({ width: 2500, height: 900 });
  try { await checkRow(); }
  finally { await page.setViewportSize({ width: 1440, height: 900 }); }
  await verifyDirectoryInput(page, remote, shells[1], shells[0], '/home/stackport');

  await page.getByRole('tab', { name: first, exact: true }).click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport/문서');
  assert.equal(await remote.getByLabel('원격 파일 이름으로 찾기').inputValue(), '보고서');
  assert.equal(await remote.getByRole('checkbox', { name: '터미널 경로 따라가기' }).isChecked(), true);
  await remote.getByRole('button', { name: '원격 파일 뒤로' }).click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  await remote.getByRole('button', { name: '원격 파일 앞으로' }).click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  await verifyDirectoryInput(page, remote, shells[0], shells[1], '/home/stackport/문서',
    process.env.STACKPORT_TEST_SFTP_DIRECTORY_SCREENSHOT);
  assert.equal(server.stats.passwords - passwordsBefore, 3);
  assert.equal(server.stats.subsystem - subsystemsBefore, 3);

  const disconnect = workspace.getByRole('button', { name: 'SFTP 연결 끊기' });
  const retry = workspace.getByRole('button', { name: 'SSH 세션의 SFTP 다시 열기' });
  await disconnect.click();
  await retry.waitFor();
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await page.getByRole('tab', { name: second, exact: true }).click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  await workspace.getByText('터미널과 별도 연결', { exact: true }).waitFor();
  await page.getByRole('tab', { name: first, exact: true }).click();
  await retry.waitFor();
  assert.equal(await disconnect.count(), 0, 'The first SSH tab should remain disconnected.');
  await retry.click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(server.stats.passwords - passwordsBefore, 3);
  assert.equal(server.stats.subsystem - subsystemsBefore, 4);

  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: `${second} 터미널 닫기`, exact: true }).click();
  for (const client of secondClients) {
    if (server.clients.has(client)) await once(client, 'close', { signal: AbortSignal.timeout(8000) });
  }
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: first, exact: true }).getAttribute('aria-selected'), 'true');
  const firstClient = [...server.clients].find(client => !existingClients.has(client));
  assert.ok(firstClient);
  await remote.getByRole('button', { name: '터미널에 경로 입력', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'SSH 터미널에 경로 입력', exact: true });
  await dialog.waitFor();
  shells[0].exit(0);
  shells[0].end();
  await dialog.getByRole('alert').getByText(/연결된 SSH 탭이나 폴더가 바뀌었습니다/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '명령 입력', exact: true }).isDisabled(), true);
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  await disconnect.waitFor({ state: 'detached' });
  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: `${first} 터미널 닫기`, exact: true }).click();
  await page.getByRole('tab', { name: first, exact: true }).waitFor({ state: 'detached' });
  if (server.clients.has(firstClient)) await once(firstClient, 'close', { signal: AbortSignal.timeout(8000) });
  await disconnect.waitFor({ state: 'detached' });
}

async function verifyQuickSftp(page, server, host, identity) {
  const ptys = server.stats.ptys.length;
  const quick = page.getByRole('dialog', { name: '빠른 연결', exact: true });
  const connection = page.getByRole('dialog', { name: 'SFTP 빠른 연결', exact: true });
  const remote = page.getByRole('region', { name: '원격 파일', exact: true });
  const remotePath = remote.getByLabel('원격 파일 경로');
  const quickButton = page.getByRole('button', { name: '빠른 연결', exact: true });
  async function open(address, action) {
    await quickButton.click();
    await quick.getByLabel('연결 주소').fill(address);
    await quick.getByRole('button', { name: action, exact: true }).click();
    await connection.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
  }

  await open(`sftp://stackport@127.0.0.1:${server.port}/home/stackport/${encodeURIComponent('문서')}`, '운영 파일 서버 PROD');
  await connection.getByLabel('SSH 암호', { exact: true }).fill(password);
  await connection.getByLabel('운영 환경 확인').fill('PROD');
  await connection.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await remotePath.inputValue(), '/home/stackport/문서');
  assert.equal(server.stats.ptys.length, ptys);

  await withHomeResolution(server, { denyListing: true }, ['.', '/missing-folder', '/home/stackport/문서'], async () => {
    await open(`sftp://stackport@127.0.0.1:${server.port}/missing-folder`, '운영 파일 서버 PROD');
    await connection.getByLabel('SSH 암호', { exact: true }).fill(password);
    await connection.getByLabel('운영 환경 확인').fill('PROD');
    await connection.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await remote.getByText(/요청한 원격 폴더를 열지 못했습니다/).waitFor();
    assert.equal(await page.getByRole('button', { name: '진단 기록 보기', exact: true }).count(), 0);
    assert.equal(await remotePath.inputValue(), '/missing-folder');
    assert.equal(await remote.getByRole('table').count(), 0);
    await remotePath.fill('/home/stackport/문서');
    await remotePath.press('Enter');
    await remote.getByText('보고서.txt', { exact: true }).waitFor();
    assert.equal(await remote.getByRole('alert').count(), 0);
  });

  const direct = await startHost(host, identity);
  try {
    await open(`sftp://localhost:${direct.port}/missing-folder`, 'SFTP 연결 준비');
    await connection.getByLabel('사용자 이름').fill('stackport');
    await connection.getByText(host.fingerprint, { exact: true }).waitFor();
    await connection.getByLabel('별도로 받은 지문과 일치합니다').check();
    await connection.getByRole('button', { name: '확인한 키 신뢰' }).click();
    await connection.getByLabel('SSH 암호', { exact: true }).fill(password);
    await connection.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    await remote.getByText(/요청한 원격 폴더를 열지 못했습니다.*서버의 시작 폴더를 표시합니다/).waitFor();
    assert.equal(await page.getByRole('button', { name: '진단 기록 보기', exact: true }).count(), 0);
    assert.equal(await remotePath.inputValue(), '/home/stackport');
    assert.equal(direct.stats.ptys.length, 0);
    await page.getByRole('button', { name: 'SFTP 연결 끊기', exact: true }).click();
    await verifyHopsClosed(server, direct);
  } finally { await direct.close(); }
}

async function verifySftpConnectionTest(page, command, profile, server) {
  const files = page.getByRole('region', { name: '파일 탐색', exact: true });
  await files.getByRole('button', { name: 'SSH 호스트 키 확인', exact: true }).click();
  const secret = files.getByLabel('SSH 암호', { exact: true });
  const testConnection = files.getByRole('button', { name: '연결 테스트', exact: true });
  const result = files.getByRole('region', { name: 'SFTP 연결 테스트 결과', exact: true });
  const deniedPassword = 'incorrect-connection-test-password';
  const shells = server.stats.ptys.length;

  await secret.fill(deniedPassword);
  assert.equal(await testConnection.isDisabled(), true);
  const before = server.stats.passwords;
  await assert.rejects(command('test_ssh_connection', {
    target: { kind: 'saved', profile, confirmation: '' }, access: 'sftp', authentication: { kind: 'password', password },
  }), /PROD/);
  assert.equal(server.stats.passwords, before);
  await files.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await testConnection.click();
  await result.getByText('SSH_AUTH_FAILED', { exact: true }).waitFor();
  assert.equal(await result.getByText('미실행', { exact: true }).count(), 2);
  assert.equal((await result.innerText()).includes(deniedPassword), false);

  await secret.fill(password);
  server.stats.rejectSftp = true;
  try {
    await testConnection.click();
    await result.getByText('SFTP_START_FAILED', { exact: true }).waitFor();
    assert.equal(await result.getByText('미실행', { exact: true }).count(), 1);
    await files.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await files.getByRole('alert').getByText('SFTP_SUBSYSTEM_FAILED', { exact: true }).waitFor();
    const { entries: [startup] } = await command('diagnostic_journal');
    assert.equal(startup.component, '파일 전용 SFTP');
    assert.equal(startup.steps[0].failure.code, 'SFTP_SUBSYSTEM_FAILED');
    await files.getByText(startup.id, { exact: true }).waitFor();
    await secret.fill(password);
  } finally { server.stats.rejectSftp = false; }

  server.uploads.denyHomeListing = true;
  try {
    await testConnection.click();
    await result.getByText('SFTP_DIRECTORY_FAILED', { exact: true }).waitFor();
    await result.getByText(/폴더 열기 \(OPENDIR\)/).waitFor();
    await result.getByText(/SFTP 인증에는 성공했습니다/).waitFor();
    assert.doesNotMatch(await result.innerText(), /home\/stackport|fixture-sftp-password/);
    assert.equal(await result.locator('dd[data-status="passed"]').count(), 3);
    const { entries } = await command('diagnostic_journal');
    const latest = entries[0];
    assert.equal(latest.component, 'SFTP');
    assert.equal(latest.steps.at(-1).failure.code, 'SFTP_DIRECTORY_FAILED');
    assert.equal(latest.steps.at(-1).phase, '시작 폴더 열기 (OPENDIR)');
    assert.doesNotMatch(JSON.stringify(entries), /home\/stackport|fixture-sftp-password|incorrect-connection-test-password/);
    await result.getByText(latest.id, { exact: true }).waitFor();
    await result.screenshot({ path: path.join(root, 'sftp-directory-diagnostic.png') });
    const openRecord = result.getByRole('button', { name: '진단 기록 보기', exact: true });
    await openRecord.click();
    const journal = page.getByRole('dialog', { name: '진단 기록', exact: true });
    const detail = journal.getByRole('region', { name: '진단 상세', exact: true });
    await detail.getByText(latest.id, { exact: true }).waitFor();
    await detail.getByText('SFTP_DIRECTORY_FAILED', { exact: true }).waitFor();
    const attempts = server.stats.passwords;
    const savedPath = path.join(root, 'sftp-probe-report.json');
    await journal.getByRole('button', { name: 'JSON 미리보기', exact: true }).click();
    await journal.getByLabel('새 JSON 파일 경로').fill(savedPath);
    await journal.getByLabel('저장할 내용을 확인했습니다').check();
    await journal.getByRole('button', { name: 'JSON 저장', exact: true }).click();
    await journal.getByText('진단 기록을 JSON 파일로 저장했습니다.', { exact: true }).waitFor();
    assert.deepEqual(JSON.parse(fs.readFileSync(savedPath, 'utf8')).entries, [latest]);
    assert.equal(server.stats.passwords, attempts, 'Saving a report must not submit the SFTP login form.');
    await page.keyboard.press('Escape');
    await journal.waitFor({ state: 'detached' });
    await openRecord.and(page.locator(':focus')).waitFor();
  } finally { server.uploads.denyHomeListing = false; }

  await testConnection.click();
  await result.getByText('SFTP 연결 테스트를 통과했습니다.', { exact: true }).waitFor();
  assert.equal(await result.locator('dd[data-status="passed"]').count(), 4);
  assert.equal((await result.innerText()).includes(password), false);
  assert.equal(server.stats.ptys.length, shells);
  assert.equal(await files.getByRole('button', { name: 'SFTP 연결 끊기', exact: true }).count(), 0);
  for (let attempt = 0; server.clients.size && attempt < 50; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(server.clients.size, 0, 'The connection tests must close their temporary SSH transport.');
}

async function verifyFolderTrees(page, remote, local, server) {
  const home = '/home/stackport';
  const branch = home + '/정리';
  const leaf = branch + '/비어 있는 폴더';
  const localPane = page.getByRole('region', { name: '로컬 파일', exact: true });
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const treeItem = (tree, name) => tree.getByRole('treeitem', { name, exact: true });
  const localTree = localPane.getByRole('tree', { name: '로컬 파일 폴더 트리', exact: true });
  const remoteTree = remote.getByRole('tree', { name: '원격 파일 폴더 트리', exact: true });
  const localAddress = localPane.getByLabel('로컬 파일 경로', { exact: true });
  const remoteAddress = remote.getByLabel('원격 파일 경로', { exact: true });
  const localFilter = localPane.getByRole('searchbox', { name: '로컬 파일 이름으로 찾기' });
  const remoteFilter = remote.getByRole('searchbox', { name: '원격 파일 이름으로 찾기' });
  const requests = server.uploads.treeRequests;
  const opens = () => requests.filter(([method]) => method === 'OPENDIR').map(([, folder]) => folder);
  await localAddress.fill(local);
  await localAddress.press('Enter');
  await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();
  const localRoot = await localAddress.inputValue();
  const localToggle = button(localPane, '로컬 파일 폴더 트리');
  const remoteToggle = button(remote, '원격 파일 폴더 트리');
  for (const toggle of [localToggle, remoteToggle]) assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  const initial = requests.length;
  await localFilter.fill('로컬 파일');
  await remoteFilter.fill('대시보드');
  await localToggle.click();
  await treeItem(localTree, localRoot).waitFor();
  assert.equal(await remoteTree.count(), 0);
  await treeItem(localTree, '하위 폴더').press('ArrowRight');
  await treeItem(localTree, '로컬 자료').waitFor();
  await remoteToggle.click();
  await treeItem(remoteTree, home).waitFor();
  for (const toggle of [localToggle, remoteToggle]) assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await remoteTree.getByText('대시보드.txt', { exact: true }).count(), 0);
  assert.equal(await treeItem(remoteTree, '.숨긴 폴더').count(), 0);
  const hidden = remote.getByLabel('숨김 파일 표시');
  await hidden.check();
  await treeItem(remoteTree, '.숨긴 폴더').waitFor();
  await hidden.uncheck();
  await treeItem(remoteTree, '.숨긴 폴더').waitFor({ state: 'hidden' });
  assert.equal(requests.length, initial, 'Opening and filtering a tree must reuse the visible listing.');

  const node = treeItem(remoteTree, '정리');
  const empty = treeItem(remoteTree, '비어 있는 폴더');
  server.uploads.denyTreeListing = branch;
  await node.locator('[data-disclosure]').first().click();
  const denied = remoteTree.getByRole('alert');
  await denied.waitFor();
  assert.doesNotMatch(await denied.innerText(), /private|branch-denied|fixture-sftp-password/);
  assert.equal(await remoteAddress.inputValue(), home);
  assert.equal(await empty.count(), 0);
  delete server.uploads.denyTreeListing;
  await node.press('ArrowRight');
  await empty.waitFor();
  await denied.waitFor({ state: 'hidden' });
  assert.deepEqual(opens(), [home, branch, branch], 'Expanding a branch must not read any grandchildren.');
  assert.ok(requests.slice(initial).some(([method, name]) => method === 'LSTAT' && name === branch));
  await empty.press('ArrowRight');
  await remoteTree.getByText('하위 폴더 없음', { exact: true }).first().waitFor();
  assert.deepEqual(opens(), [home, branch, branch, leaf]);
  await node.press('ArrowLeft');
  await empty.waitFor({ state: 'hidden' });
  await node.press('ArrowRight');
  await empty.waitFor();
  const focused = item => item.evaluate(element => element === document.activeElement);
  await node.press('ArrowRight');
  assert.ok(await focused(empty));
  await empty.press('ArrowLeft');
  assert.ok(await focused(node));
  await node.press('Home');
  assert.ok(await focused(treeItem(remoteTree, home)));
  await page.keyboard.press('End');
  assert.ok(await focused(treeItem(remoteTree, '삭제 중 변경 폴더')));
  await page.keyboard.press('ArrowUp');
  assert.ok(await focused(empty));
  assert.equal(await localAddress.inputValue(), localRoot);
  assert.equal(await remoteAddress.inputValue(), home);
  assert.equal(await localFilter.inputValue(), '로컬 파일');
  assert.equal(await remoteFilter.inputValue(), '대시보드');
  assert.ok(await button(localPane, '로컬 파일 뒤로').isDisabled());
  assert.ok(await button(remote, '원격 파일 뒤로').isDisabled());
  const treeTop = tree => tree.evaluate(el => el.getBoundingClientRect().top);
  assert.ok(Math.abs((await treeTop(localTree)) - (await treeTop(remoteTree))) <= 2,
    'Local and remote tools must leave the two folder trees aligned in the default desktop layout.');
  await page.screenshot({ path: path.join(root, 'file-folder-trees.png') });

  // Expansion is only a preview. Both transfer dialogs must still use the file list's folder.
  await button(localPane, '로컬 파일.txt 업로드').click();
  const upload = page.getByRole('dialog', { name: '로컬 파일 업로드', exact: true });
  assert.equal((await upload.locator('.files-download-source').innerText()).split('\n').at(-1), home);
  await page.keyboard.press('Escape');
  await upload.waitFor({ state: 'hidden' });
  await button(remote, '대시보드.txt 다운로드').click();
  const download = page.getByRole('dialog', { name: '원격 파일 다운로드', exact: true });
  const destination = await download.getByLabel('로컬 저장 경로').inputValue();
  assert.equal(path.normalize(destination).toLowerCase(), path.join(local, '대시보드.txt').toLowerCase());
  await page.keyboard.press('Escape');
  await download.waitFor({ state: 'hidden' });

  await empty.press('Enter');
  await remote.getByText('표시할 파일이 없습니다.', { exact: true }).waitFor();
  assert.equal(await remoteAddress.inputValue(), leaf);
  assert.equal(await remoteFilter.inputValue(), '');
  assert.equal(await localFilter.inputValue(), '로컬 파일');
  await treeItem(remoteTree, home).waitFor();
  await button(remote, '원격 파일 뒤로').click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(await remoteAddress.inputValue(), home);
  await button(remote, '원격 파일 앞으로').click();
  await remote.getByText('표시할 파일이 없습니다.', { exact: true }).waitFor();
  assert.equal(await remoteAddress.inputValue(), leaf);
  await treeItem(localTree, '로컬 자료').getByText('로컬 자료', { exact: true }).click();
  await localPane.getByText('표시할 파일이 없습니다.', { exact: true }).waitFor();
  assert.equal(path.normalize(await localAddress.inputValue()), path.join(localRoot, '하위 폴더', '로컬 자료'));
  await button(localPane, '로컬 파일 뒤로').click();
  await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();
  assert.equal(await localAddress.inputValue(), localRoot);
  assert.equal(await remoteAddress.inputValue(), leaf);
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await page.setViewportSize({ width: 900, height: 650 });
    await button(page, '원격 파일 보기').click();
    await remoteTree.waitFor();
    assert.ok(await remoteTree.evaluate(tree => tree.getBoundingClientRect().height > 0 && tree.getBoundingClientRect().right <= innerWidth));
    await page.screenshot({ path: path.join(root, 'file-folder-tree-compact.png') });
    await button(page, '로컬 파일 보기').click();
    await localTree.waitFor();
    await localToggle.click();
    await localTree.waitFor({ state: 'hidden' });
    await button(page, '원격 파일 보기').click();
    await remoteTree.waitFor();
    await treeItem(remoteTree, leaf.split('/').at(-1)).press('Escape');
    await remoteTree.waitFor({ state: 'detached' });
    assert.ok(await focused(remoteToggle));
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: null });
  }
  await remoteToggle.click();
  await treeItem(remoteTree, leaf).waitFor();
  await button(remote, '원격 파일 뒤로').click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  const previous = opens();
  server.uploads.aliases.set(branch, '/home');
  try {
    await node.press('ArrowRight');
    await remoteTree.getByRole('alert').getByText(/경로가 바뀌었습니다/).waitFor();
    assert.deepEqual(opens(), previous, 'Changed branch paths must be rejected before OPENDIR.');
    assert.equal(await remoteAddress.inputValue(), home);
  } finally {
    server.uploads.aliases.delete(branch);
  }
  assert.equal(server.stats.passwords, 1);
  assert.equal(server.stats.subsystem, 1);
}

async function verifyEntryProperties(page, remote, requests, home) {
  const properties = page.getByRole('dialog', { name: '원격 항목 속성', exact: true });
  const action = name => remote.getByRole('button', { name, exact: true });
  const close = async () => {
    await properties.getByRole('button', { name: '확인', exact: true }).click();
    await properties.waitFor({ state: 'detached' });
  };
  assert.equal(requests.some(([operation]) => operation === 'LSTAT' || operation === 'STAT' || operation === 'READLINK'), false,
    'Listing or trying a folder must not automatically request item properties.');
  let start = requests.length;
  const stat = name => [['REALPATH', home], ['LSTAT', home + '/' + name]];
  const original = await remote.getByRole('row').filter({ hasText: '문서' }).elementHandle();
  const before = await original.innerText();
  await action('문서 속성').click();
  const failure = properties.getByRole('alert').filter({ hasText: /LSTAT/ });
  await failure.waitFor();
  assert.doesNotMatch(await failure.innerText(), /private|denied-stat/);
  assert.deepEqual(requests.slice(start), stat('문서'));
  assert.equal(await original.evaluate(row => row.isConnected && row.innerText), before);
  await properties.getByRole('button', { name: '새로고침', exact: true }).click();
  await properties.getByText('0750', { exact: true }).waitFor();
  await failure.waitFor({ state: 'detached' });
  await close();
  await action('문서').waitFor();
  assert.equal(await action('문서 폴더로 열어 보기').count(), 0);
  assert.deepEqual(requests.slice(start), [...stat('문서'), ...stat('문서')]);

  start = requests.length;
  await action('알려진 링크 속성').click();
  const target = properties.getByText(relativeLinkTarget, { exact: true });
  await target.waitFor();
  assert.equal(await target.evaluate(node => !node.closest('a,button') && !node.querySelector('a,b,button')), true);
  const viewport = page.viewportSize();
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await page.setViewportSize({ width: 365, height: 410 });
    await target.scrollIntoViewIfNeeded();
    assert.ok(await properties.evaluate(element => {
      const body = element.querySelector('.sftp-properties-content');
      const actions = element.querySelector('.dialog-actions').getBoundingClientRect();
      return body.scrollWidth <= body.clientWidth && element.scrollWidth <= element.clientWidth
        && actions.bottom <= innerHeight && actions.top >= body.getBoundingClientRect().bottom - 1;
    }), 'Narrow SFTP properties should scroll vertically and keep actions visible.');
    await properties.screenshot({ path: path.join(root, 'sftp-properties-link-narrow.png') });
  } finally {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: null });
  }
  await close();
  assert.deepEqual(requests.slice(start), [...stat('알려진 링크'), ['READLINK', home + '/알려진 링크']]);
  assert.equal(await remote.getByRole('row').filter({ hasText: '알려진 링크' }).getByRole('button').count(), 1);
  await action('알려진 링크 속성').waitFor();

  start = requests.length;
  const name = '대시보드.txt';
  const expected = downloadFixtures.get(name).data;
  await action(name + ' 속성').click();
  await properties.getByText('일반 파일', { exact: true }).waitFor();
  await properties.getByText('0640', { exact: true }).waitFor();
  await properties.screenshot({ path: path.join(root, 'sftp-properties.png') });
  await close();
  assert.deepEqual(requests.slice(start), stat(name), 'Inspecting a file must not open it.');
  assert.equal(await action(name + ' 폴더로 열어 보기').count(), 0);
  await action(name + ' 미리보기').click();
  const preview = page.getByRole('dialog', { name: '파일 미리보기' });
  assert.equal(await preview.getByLabel('UTF-8 원문', { exact: true }).textContent(), expected.toString());
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });

  await action(name + ' 다운로드').click();
  const download = page.getByRole('dialog', { name: '원격 파일 다운로드' });
  const destination = path.join(root, '유형확인.txt');
  await download.getByLabel('로컬 저장 경로').fill(destination);
  await download.getByRole('button', { name: '다운로드', exact: true }).click();
  await page.getByRole('status').getByText('다운로드 완료', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(destination), expected);
}

async function verifySftpPairGuards(page, command, id, sourceId, target, fixture) {
  const list = id => command('list_sftp_directory', { id, path: { kind: 'text', value: path.posix.dirname(target) } });
  const [from, to] = await Promise.all([list(sourceId), list(id)]);
  const { location, kind, size, modified } = from.entries.find(entry => entry.name === path.posix.basename(target));
  const copy = overrides => page.evaluate(async args => {
    const native = window.__TAURI_INTERNALS__;
    const progress = native.transformCallback(() => {});
    try {
      return await native.invoke('copy_between_sftp_sessions', { ...args, progress: `__CHANNEL__:${progress}` });
    } finally {
      native.unregisterCallback(progress);
    }
  }, {
    id, sourceId, parent: from.location, source: { location, kind, size, modified },
    directory: to.location, name: '거부할 복사.bin', confirmation: 'PROD', ...overrides,
  });
  await assert.rejects(copy({ id: sourceId }), /서로 다른 SFTP 연결/);
  await assert.rejects(copy({ confirmation: '' }), /PROD/);
  await assert.rejects(copy({ parent: from.parent }), /현재 원격 폴더/);
  await assert.rejects(copy({ name: '문서/거부할 복사.bin' }), /경로 구분자/);
  fixture.attrs.mtime++;
  try {
    await assert.rejects(copy({}), /목록을 읽은 뒤 변경/);
  } finally {
    fixture.attrs.mtime--;
  }
}

async function verifySftpPairQueue(page, left, right, production, development, different, newFile) {
  const home = '/home/stackport/';
  const nested = home + '정리/';
  const matching = '대시보드.txt';
  const report = '보고서.html';
  const original = Buffer.from(production.files.get(home + different).data);
  const changed = Buffer.from(development.files.get(home + different).data);
  assert.notDeepEqual(changed, original);
  const queue = page.getByRole('dialog', { name: 'SFTP 서버 간 일괄 복사', exact: true });
  const list = queue.getByRole('list', { name: '전송 파일', exact: true });
  const item = name => list.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
  const action = name => queue.getByRole('button', { name, exact: true });
  const approval = queue.getByLabel('운영 환경 확인', { exact: true });
  const policy = queue.getByLabel('이름 충돌 시', { exact: true });
  const dragged = (pane, name) => pane.locator('.files-entry[draggable="true"]').filter({ has: page.getByText(name, { exact: true }) });
  const folder = pane => pane.getByRole('button', { name: '정리', exact: true });
  const select = async (pane, names) => {
    const mode = pane.getByRole('button', { name: '여러 파일 선택', exact: true });
    if (await mode.getAttribute('aria-pressed') === 'true') await mode.click();
    await mode.click();
    for (const name of names) await pane.getByRole('checkbox', { name: name + ' 선택', exact: true }).check();
  };
  const open = async (pane, names) => {
    await select(pane, names);
    const direction = pane === left ? '오른쪽' : '왼쪽';
    await pane.getByRole('button', { name: `선택 ${names.length}개 ${direction}으로 복사`, exact: true }).click();
    await list.waitFor();
    assert.deepEqual(await list.getByRole('listitem').locator('strong').allTextContents(), names);
  };
  const start = async (collision, target, label = '복사 시작') => {
    await policy.selectOption(collision);
    const button = action(label);
    if (target === production) {
      assert.equal(await approval.inputValue(), '');
      assert.ok(await button.isDisabled());
      await approval.fill('PROD');
    } else assert.equal(await approval.count(), 0);
    await button.click();
  };
  const close = async (button = '확인') => {
    await action(button).click();
    await queue.waitFor({ state: 'detached' });
    for (const uploads of [production, development]) {
      assert.ok([...uploads.files.keys()].every(key => !path.posix.basename(key).startsWith('.stackport-upload-')));
    }
  };

  // Foreign drags and drops within the source pane cannot start a cross-session transfer.
  for (const pane of [left, right]) {
    assert.equal(await pane.getAttribute('data-native-upload-target'), null);
    assert.equal(await pane.locator('[data-native-upload-target]').count(), 0);
  }
  assert.equal(await folder(right).evaluate(target => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('application/x-stackport-files', 'foreign-marker');
    return target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }), true);
  await dragged(left, report).dragTo(folder(left));
  assert.equal(await page.getByRole('dialog').count(), 0);
  // A drop on the size cell still targets its directory, never the parent.
  const directoryRow = right.getByRole('row').filter({ has: page.getByRole('button', { name: '정리', exact: true }) });
  await dragged(left, report).dragTo(directoryRow.getByRole('cell').nth(1));
  await queue.getByText('/home/stackport/정리', { exact: true }).waitFor();
  await item(report).getByText('대기', { exact: true }).waitFor();
  assert.equal(await approval.count(), 0);
  await close('닫기');
  assert.equal(development.files.has(nested + report), false);

  // Dragging a selected row includes the whole selection. A failed write must be retryable on its own.
  await select(right, [matching, report]);
  await dragged(right, report).dragTo(folder(left));
  await queue.getByText('/home/stackport/정리', { exact: true }).waitFor();
  assert.deepEqual(await list.getByRole('listitem').locator('strong').allTextContents(), [matching, report]);
  assert.deepEqual(await policy.locator('option').evaluateAll(options => options.map(option => option.value)),
    ['error', 'skip', 'rename', 'match_metadata', 'match_sha256']);
  assert.equal(production.files.has(nested + report), false);
  production.behavior = 'corrupt';
  await start('error', production);
  await item(matching).getByText(/SHA-256/).waitFor();
  await item(report).getByText('완료', { exact: true }).waitFor();
  assert.equal(production.files.has(nested + matching), false);
  const saved = production.files.get(nested + report);
  assert.deepEqual(saved.data, downloadFixtures.get(report).data);
  await item(report).getByText('SHA-256', { exact: true }).click();
  await item(report).getByText(createHash('sha256').update(saved.data).digest('hex'), { exact: true }).waitFor();
  await queue.screenshot({ path: path.join(root, 'sftp-pair-queue.png') });
  const viewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 380, height: 720 });
    await item(report).getByText('SHA-256', { exact: true }).scrollIntoViewIfNeeded();
    assert.ok(await queue.evaluate(el => {
      const body = el.querySelector('.sftp-queue-body');
      const footer = el.querySelector('.sftp-queue-footer').getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && body.scrollWidth <= body.clientWidth
        && footer.bottom <= innerHeight && footer.top >= body.getBoundingClientRect().bottom - 1;
    }), 'Keep the queue actions visible in narrow windows.');
    await queue.screenshot({ path: path.join(root, 'sftp-pair-queue-narrow.png') });
  } finally {
    await page.setViewportSize(viewport);
  }
  await start('error', production, '남은 파일 전송');
  await item(matching).getByText('완료', { exact: true }).waitFor();
  await close();
  assert.strictEqual(production.files.get(nested + report), saved);
  assert.deepEqual(production.files.get(nested + matching).data, downloadFixtures.get(matching).data);

  // Metadata matches even for the modified binary. SHA-256 detects the one-byte change.
  await open(left, [different, matching]);
  await start('match_metadata', development);
  for (const name of [different, matching]) await item(name).getByText('파일 크기와 수정 시각이 같습니다.', { exact: true }).waitFor();
  await close();
  await open(left, [different, matching]);
  await start('match_sha256', development);
  await item(different).getByText(/SHA-256이 다릅니다/).waitFor();
  await item(matching).getByText('SHA-256이 같습니다.', { exact: true }).waitFor();
  await start('rename', development, '남은 파일 전송');
  const alternate = different.replace(/\.bin$/, ' (2).bin');
  await item(different).getByText('저장 이름 · ' + alternate, { exact: true }).waitFor();
  await close();
  await right.getByText(alternate, { exact: true }).waitFor();
  assert.deepEqual(development.files.get(home + alternate).data, original);
  assert.deepEqual(development.files.get(home + different).data, changed);

  await open(right, [newFile, different]);
  await start('error', production);
  await item(newFile).getByText('완료', { exact: true }).waitFor();
  await item(different).getByText('실패', { exact: true }).waitFor();
  await start('skip', production, '남은 파일 전송');
  await item(different).getByText('건너뜀', { exact: true }).waitFor();
  await close();
  await left.getByText(newFile, { exact: true }).waitFor();
  assert.deepEqual(production.files.get(home + newFile).data, development.files.get(home + newFile).data);
  assert.deepEqual(production.files.get(home + different).data, original);

  const withFirstWriteHeld = async (target, check) => {
    const held = new Promise(resolve => { target.holdWrite = resolve; });
    await start('rename', target);
    const release = await Promise.race([held, new Promise((_, reject) => {
      setTimeout(() => reject(new Error('The first queued SFTP write was not held.')), 5000).unref();
    })]);
    try {
      await check();
    } finally {
      release();
    }
  };

  // Pause at the file boundary. A fresh approval is required to write the remaining file to PROD.
  const first = '미리보기.png';
  const next = '전송.bin';
  const firstPath = home + '미리보기 (2).png';
  const nextPath = home + '전송 (2).bin';
  const existing = [...production.files.keys()];
  const resume = action('전송 재개');
  await open(right, [first, next]);
  const directoryReads = production.openDirectories;
  await withFirstWriteHeld(production, async () => {
    await action('일시정지').click();
    await action('일시정지 취소').click();
    await action('일시정지').click();
    await action('일시정지 취소').waitFor();
    assert.equal(production.files.has(firstPath), false);
  });
  await resume.waitFor();
  await item(first).getByText('완료', { exact: true }).waitFor();
  await item(next).getByText('대기', { exact: true }).waitFor();
  const publishedFirst = production.files.get(firstPath);
  assert.deepEqual(publishedFirst.data, downloadFixtures.get(first).data);
  assert.deepEqual([...production.files.keys()], [...existing, firstPath]);
  assert.equal(await policy.inputValue(), 'rename');
  assert.ok(await policy.isDisabled());
  assert.equal(await approval.inputValue(), '');
  assert.ok(await approval.evaluate(input => input === document.activeElement));
  assert.ok(await resume.isDisabled());
  try {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'light');
    await queue.screenshot({ path: path.join(root, 'sftp-pair-queue-paused.png') });
    await page.setViewportSize({ width: 380, height: 460 });
    await approval.scrollIntoViewIfNeeded();
    assert.ok(await resume.evaluate(button => {
      const bar = button.closest('.sftp-queue-footer').getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return box.top >= bar.top && box.bottom <= Math.min(bar.bottom, innerHeight)
        && box.left >= 0 && box.right <= innerWidth;
    }), 'Keep the resume button visible when the queue is paused in a short window.');
    await queue.screenshot({ path: path.join(root, 'sftp-pair-queue-paused-narrow.png') });
  } finally {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: null });
  }
  await approval.fill('prod');
  assert.ok(await resume.isDisabled());
  assert.equal(production.files.has(nextPath), false);
  await approval.fill('PROD');
  assert.equal(production.openDirectories, directoryReads, 'Do not lock the SFTP channel for a background refresh while paused.');
  await resume.click();
  await item(next).getByText('완료', { exact: true }).waitFor();
  await close();
  await left.getByText('전송 (2).bin', { exact: true }).waitFor();
  assert.equal(production.openDirectories, directoryReads + 1, 'Refresh the destination once when the queue closes.');
  assert.strictEqual(production.files.get(firstPath), publishedFirst);
  assert.deepEqual(production.files.get(nextPath).data, downloadFixtures.get(next).data);
  assert.deepEqual([...production.files.keys()], [...existing, firstPath, nextPath]);

  // Stop takes precedence over a pending pause and cleans up the in-flight write.
  const before = [...development.files.keys()];
  await open(left, ['느린 파일.bin', '전송.bin']);
  await withFirstWriteHeld(development, async () => {
    await action('일시정지').click();
    await action('일시정지 취소').waitFor();
    await action('전송 중지').click();
    await queue.getByText('복사 중단을 요청했습니다.', { exact: true }).waitFor();
  });
  await item('느린 파일.bin').getByText('중단', { exact: true }).waitFor();
  await item('전송.bin').getByText('대기', { exact: true }).waitFor();
  assert.equal(await resume.count(), 0);
  await close('닫기');
  assert.deepEqual([...development.files.keys()], before);

  // Changing a listed source invalidates the selection even for a skip policy.
  await open(left, [different]);
  const fixture = production.files.get(home + different);
  const attrs = fixture.attrs;
  try {
    fixture.attrs = { ...attrs, size: original.length + 1 };
    await start('skip', development);
    await item(different).getByText(/목록을 읽은 뒤 변경/).waitFor();
    await close('닫기');
  } finally {
    fixture.attrs = attrs;
  }
  assert.deepEqual([...development.files.keys()], before);

  // The server committed a rename but lost the publication acknowledgement.
  // The queue must stop and never issue another copy of that same source.
  const published = home + '보고서 (2).html';
  const following = home + '대시보드 (2).txt';
  development.beforeRenameReply = (to, channel, id) => {
    if (to !== published) return false;
    development.beforeRenameReply = null;
    channel.status(id, code.CONNECTION_LOST);
    return true;
  };
  await open(left, [report, matching]);
  await start('rename', development);
  await item(report).getByText('저장 미확인', { exact: true }).waitFor();
  await item(report).getByText(/보고서 \(2\)\.html/).waitFor();
  await item(matching).getByText('대기', { exact: true }).waitFor();
  const unconfirmed = development.files.get(published);
  assert.deepEqual(unconfirmed.data, downloadFixtures.get(report).data);
  assert.equal(development.files.has(following), false);
  await start('rename', development, '남은 파일 전송');
  await item(matching).getByText('완료', { exact: true }).waitFor();
  await item(report).getByText('저장 미확인', { exact: true }).waitFor();
  await close();
  assert.strictEqual(development.files.get(published), unconfirmed);
  assert.equal(development.files.has(home + '보고서 (3).html'), false);
  assert.deepEqual(development.files.get(following).data, downloadFixtures.get(matching).data);
}

async function verifySftpPair(page, command, profile, destination, identity) {
  const host = makeHost();
  const source = await startHost(host, identity);
  try {
    const name = '서버 간 복사.bin';
    const target = '/home/stackport/' + name;
    const bytes = Buffer.concat([Buffer.from(name), downloadFixtures.get('전송.bin').data]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const fixture = { data: Buffer.from(bytes), attrs: { ...file(name).attrs, size: bytes.length } };
    source.uploads.files.set(target, fixture);

    const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
    const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
    await workspace.getByLabel('SSH 암호', { exact: true }).fill(password);
    await workspace.getByLabel('운영 환경 확인').fill('PROD');
    await workspace.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(await remote.getByText(name, { exact: true }).count(), 0);

    await addSshFixtureProfile(page, '개발 파일 서버', source.port, 'DEV');
    await page.getByRole('button', { name: 'SSH 개발 파일 서버 연결', exact: true }).click();
    const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
    await ssh.getByRole('button', { name: '지문 확인', exact: true }).click();
    await ssh.getByText(host.fingerprint, { exact: true }).waitFor();
    await ssh.getByRole('radio').check();
    await ssh.getByRole('button', { name: '지문을 확인하고 신뢰', exact: true }).click();
    await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    await ssh.getByRole('button', { name: '연결', exact: true }).click();
    const shared = workspace.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true });
    await shared.waitFor();
    await remote.getByText(name, { exact: true }).waitFor();

    // SSH initially opens the file view next to the terminal. Give both remote panes the full workspace.
    const tools = page.getByRole('navigation', { name: '작업 도구', exact: true });
    const tool = name => tools.getByRole('button', { name, exact: true });
    await page.getByRole('button', { name: '화면 분할', exact: true, pressed: true }).click();
    await tool('파일 탐색').click();
    const pair = workspace.getByRole('button', { name: '원격 간 탐색', exact: true });
    const left = workspace.getByRole('region', { name: '왼쪽 원격 파일', exact: true });
    const right = workspace.getByRole('region', { name: '오른쪽 원격 파일', exact: true });
    const swap = workspace.getByRole('button', { name: '좌우 바꾸기', exact: true });
    const leftSession = workspace.getByLabel('왼쪽 SFTP 연결', { exact: true });
    const rightSession = workspace.getByLabel('오른쪽 SFTP 연결', { exact: true });
    await pair.click();
    await right.getByText(name, { exact: true }).waitFor();
    assert.equal(await pair.getAttribute('aria-pressed'), 'true');
    const id = await leftSession.inputValue();
    const sourceId = await rightSession.inputValue();
    assert.notEqual(id, sourceId);
    assert.equal(await leftSession.locator('option:disabled').getAttribute('value'), sourceId);
    assert.equal(await rightSession.locator('option:disabled').getAttribute('value'), id);
    const currentSession = page.locator('.explorer-session[aria-current="true"]');
    await currentSession.filter({ hasText: '개발 파일 서버' }).waitFor();
    const selecting = right.getByRole('button', { name: '여러 파일 선택', exact: true });
    await selecting.click();
    await right.getByRole('checkbox', { name: name + ' 선택', exact: true }).check();
    await swap.click();
    await swap.click();
    assert.equal(await selecting.getAttribute('aria-pressed'), 'false', 'Swapping sessions twice must not restore an old selection.');
    await selecting.click();
    await right.getByRole('checkbox', { name: name + ' 선택', exact: true }).check();
    await left.getByRole('button', { name: '문서', exact: true }).click();
    await currentSession.filter({ hasText: '운영 파일 서버' }).waitFor();
    await left.getByText('보고서.txt', { exact: true }).waitFor();
    assert.equal(await right.getByLabel('오른쪽 원격 파일 경로').inputValue(), '/home/stackport');
    await swap.click();
    await right.getByText('보고서.txt', { exact: true }).waitFor();
    await left.getByText(name, { exact: true }).waitFor();
    await currentSession.filter({ hasText: '운영 파일 서버' }).waitFor();
    assert.equal(await rightSession.inputValue(), id);
    assert.equal(await leftSession.inputValue(), sourceId);
    await swap.click();
    await left.getByRole('button', { name: '왼쪽 원격 파일 상위 폴더', exact: true }).click();
    await left.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(await left.getByLabel('왼쪽 원격 파일 경로').inputValue(), '/home/stackport');
    assert.equal(await left.getByText(name, { exact: true }).count(), 0);
    assert.equal(await selecting.getAttribute('aria-pressed'), 'false', 'Restoring a folder must not restore an old selection.');
    const open = right.getByRole('button', { name: name + ' 왼쪽으로 복사', exact: true });
    await open.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(root, 'sftp-pair.png') });
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 900, height: 650 });
    await workspace.getByRole('button', { name: '왼쪽 원격 파일 보기', exact: true }).click();
    await left.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.ok(await right.isHidden());
    await workspace.getByRole('button', { name: '오른쪽 원격 파일 보기', exact: true }).click();
    await open.waitFor();
    assert.ok(await left.isHidden());
    await page.setViewportSize(viewport);

    // The two paths are identical, but each belongs to a different SSH server.
    await verifySftpPairGuards(page, command, id, sourceId, target, fixture);
    assert.equal(destination.uploads.files.size, 0);
    const dialog = page.getByRole('dialog', { name: 'SFTP 서버 간 복사', exact: true });
    const confirm = dialog.getByLabel('운영 환경 확인');
    const submit = dialog.getByRole('button', { name: '복사', exact: true });
    await open.click();
    assert.equal(await dialog.getByLabel('대상 파일 이름').inputValue(), name);
    assert.ok(await submit.isDisabled(), 'Approve the production destination before copying.');
    await dialog.screenshot({ path: path.join(root, 'sftp-pair-copy.png') });
    try {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
      await page.setViewportSize({ width: 365, height: 410 });
      await confirm.scrollIntoViewIfNeeded();
      assert.ok(await dialog.evaluate(element => {
        const body = element.querySelector('.sftp-pair-body');
        const actions = element.querySelector('.dialog-actions').getBoundingClientRect();
        return body.scrollWidth <= body.clientWidth && element.scrollWidth <= element.clientWidth
          && actions.bottom <= innerHeight && actions.top >= body.getBoundingClientRect().bottom - 1;
      }), 'Keep copy actions visible in narrow windows.');
      await dialog.screenshot({ path: path.join(root, 'sftp-pair-copy-narrow.png') });
    } finally {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: null });
    }
    await confirm.fill('PROD');
    destination.uploads.behavior = 'corrupt';
    await submit.click();
    await dialog.getByRole('alert').filter({ hasText: /SHA-256/ }).waitFor();
    assert.equal(destination.uploads.files.size, 0, 'Remove the corrupted staging file before retrying.');
    await submit.click();
    await dialog.waitFor({ state: 'detached' });
    const result = workspace.getByRole('status').filter({ hasText: '서버 간 복사 완료' });
    await result.getByText('SHA-256', { exact: true }).click();
    await result.getByText(digest, { exact: true }).waitFor();
    await left.getByText(name, { exact: true }).waitFor();
    assert.deepEqual(destination.uploads.files.get(target).data, bytes);
    assert.deepEqual(source.uploads.files.get(target).data, bytes);
    const { events } = await command('list_audit_events', { before: null });
    const sent = events.find(event => event.operation === 'sftp.copy.send' && event.outcome === 'succeeded');
    const received = events.find(event => event.operation === 'sftp.copy.receive' && event.outcome === 'succeeded');
    assert.equal(sent.environment, 'DEV');
    assert.equal(received.profile_id, profile.id);
    assert.equal(received.correlation_id, sent.correlation_id);
    assert.doesNotMatch(JSON.stringify([sent, received]), /서버 간 복사|fixture-sftp-password/);

    const compare = workspace.getByRole('button', { name: '파일 비교', exact: true });
    const comparison = page.getByRole('dialog', { name: '파일 비교', exact: true });
    const leftFile = comparison.getByRole('combobox', { name: '왼쪽 원격 파일', exact: true });
    const rightFile = comparison.getByRole('combobox', { name: '오른쪽 원격 파일', exact: true });
    const run = comparison.getByRole('button', { name: '내용 비교', exact: true });
    const view = comparison.getByRole('button', { name: '차이 보기', exact: true });
    const difference = page.getByRole('dialog', { name: '파일 차이', exact: true });
    const closeDialog = async modal => {
      await modal.getByRole('button', { name: '닫기', exact: true }).click();
      await modal.waitFor({ state: 'detached' });
    };
    const compareFiles = async (first, second, expected) => {
      await leftFile.selectOption({ label: first });
      await rightFile.selectOption({ label: second });
      await run.click();
      await comparison.getByText(expected, { exact: true }).waitFor();
    };
    await compare.click();
    await compareFiles(name, name, '내용 일치');
    assert.equal(await view.count(), 0);
    await closeDialog(comparison);

    // A second copy with different contents must leave the published bytes untouched.
    fixture.data[0] ^= 0xff;
    await open.click();
    await confirm.fill('PROD');
    await submit.click();
    await dialog.getByRole('alert').filter({ hasText: /같은 이름/ }).waitFor();
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(destination.uploads.files.get(target).data, bytes);
    for (const server of [source, destination]) assert.deepEqual([...server.uploads.files.keys()], [target]);

    // Same path, size and timestamp, but only the right server's bytes changed.
    await compare.click();
    await compareFiles(name, name, '내용 다름');
    await comparison.getByText(/차이 보기는 양쪽 파일 64 KiB 이하/).waitFor();
    assert.equal(await view.count(), 0);
    await comparison.getByText('SHA-256', { exact: true }).click();
    assert.deepEqual(await comparison.locator('details dt').allTextContents(), ['왼쪽', '오른쪽']);
    assert.deepEqual(await comparison.locator('details dd code').allTextContents(), [
      digest, createHash('sha256').update(fixture.data).digest('hex'),
    ]);
    await comparison.screenshot({ path: path.join(root, 'sftp-pair-compare.png') });
    try {
      await page.setViewportSize({ width: 365, height: 460 });
      assert.ok(await comparison.evaluate(el => el.scrollWidth <= el.clientWidth));
      await comparison.getByText('SHA-256', { exact: true }).scrollIntoViewIfNeeded();
      await comparison.screenshot({ path: path.join(root, 'sftp-pair-compare-narrow.png') });
    } finally {
      await page.setViewportSize(viewport);
    }

    await compareFiles('대시보드.txt', '보고서.html', '내용 다름');
    await view.click();
    const lines = difference.getByRole('table', { name: '텍스트 줄 비교', exact: true });
    await lines.getByText(downloadFixtures.get('대시보드.txt').data.toString(), { exact: true }).waitFor();
    await lines.getByText(htmlSource, { exact: true }).waitFor();
    assert.deepEqual(await lines.getByRole('columnheader').allTextContents(), ['왼쪽 줄', '오른쪽 줄', '내용']);
    await difference.getByRole('button', { name: '텍스트 병합', exact: true }).click();
    const merge = page.getByRole('dialog', { name: '텍스트 병합', exact: true });
    assert.ok(await merge.getByRole('radio', { name: '왼쪽 사용', exact: true }).isChecked());
    await merge.getByRole('radio', { name: '오른쪽 사용', exact: true }).check();
    await merge.getByText(/병합 결과 미리보기/).click();
    assert.equal(await merge.getByLabel('병합 결과', { exact: true }).textContent(), htmlSource);
    await closeDialog(merge);
    await closeDialog(difference);

    await compareFiles('미리보기.png', '대시보드.txt', '내용 다름');
    await view.click();
    const hex = difference.getByRole('table', { name: '바이너리 바이트 비교', exact: true });
    await hex.waitFor();
    assert.deepEqual(await hex.getByRole('columnheader').allTextContents(), ['오프셋', '왼쪽 HEX', '오른쪽 HEX']);
    const offset = page.getByRole('rowheader', { name: '00000000', exact: true });
    const firstBytes = hex.getByRole('row').filter({ has: offset }).getByRole('cell');
    assert.deepEqual(await firstBytes.evaluateAll(cells => cells.map(cell => cell.querySelector('mark').textContent)), ['89', '30']);
    await closeDialog(difference);

    await rightFile.selectOption({ label: name });
    fixture.attrs.mtime++;
    try {
      await run.click();
      await comparison.getByRole('alert').filter({ hasText: /오른쪽 파일.*목록을 읽은 뒤 파일이 변경/ }).waitFor();
    } finally {
      fixture.attrs.mtime--;
    }
    await closeDialog(comparison);

    // Reverse the transfer. Only the destination controls whether production approval is required.
    const returnName = '운영에서 받은 복사본.bin';
    const returnPath = '/home/stackport/' + returnName;
    assert.equal(await right.getByText(returnName, { exact: true }).count(), 0);
    await left.getByRole('button', { name: name + ' 오른쪽으로 복사', exact: true }).click();
    await dialog.getByLabel('대상 파일 이름').fill(returnName);
    assert.equal(await confirm.count(), 0);

    // Hold the first write acknowledgement until the client has cancelled the in-flight transfer.
    const held = new Promise(resolve => { source.uploads.holdWrite = resolve; });
    await submit.click();
    const release = await Promise.race([held, new Promise((_, reject) => {
      setTimeout(() => reject(new Error('The reverse SFTP write was not held.')), 5000).unref();
    })]);
    try {
      await dialog.getByRole('button', { name: '복사 중단', exact: true }).click();
      await dialog.getByText('복사 중단을 요청했습니다.', { exact: true }).waitFor();
    } finally {
      release();
    }
    await dialog.getByText('복사가 중단되었습니다.', { exact: true }).waitFor();
    assert.deepEqual([...source.uploads.files.keys()], [target], 'Cancellation must remove the staging file.');
    await submit.click();
    await dialog.waitFor({ state: 'detached' });
    await right.getByText(returnName, { exact: true }).waitFor();
    await result.getByText('SHA-256', { exact: true }).click();
    await result.getByText(digest, { exact: true }).waitFor();
    assert.deepEqual(source.uploads.files.get(returnPath).data, bytes);
    assert.deepEqual(destination.uploads.files.get(target).data, bytes);
    assert.deepEqual([...source.uploads.files.keys()], [target, returnPath]);
    assert.deepEqual([...destination.uploads.files.keys()], [target]);

    const folders = page.getByRole('dialog', { name: '폴더 비교', exact: true });
    const table = folders.getByRole('table', { name: '폴더 비교 결과', exact: true });
    const row = name => table.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
    const filter = folders.getByLabel('비교 결과 필터');
    const refresh = folders.getByRole('button', { name: '다시 비교', exact: true });
    const sync = folders.getByRole('button', { name: '동기화 계획', exact: true });
    const oneSided = row(returnName).getByText('오른쪽에만 있음', { exact: true });
    const home = path.posix.dirname(target);
    const checkRoots = async () => {
      // Reject a redirected left root and an inaccessible right root without showing stale rows.
      destination.uploads.aliases.set(home, home + '/문서');
      source.uploads.homeResolution = { requests: [], denyStatOnce: home };
      try {
        await refresh.click();
        await folders.getByRole('alert').filter({ hasText: /왼쪽 폴더.*폴더 경로가 바뀌었습니다/ }).waitFor();
        await folders.getByRole('alert').filter({ hasText: /오른쪽 폴더.*접근을 거부/ }).waitFor();
        assert.equal(source.uploads.homeResolution.denyStatOnce, undefined, 'The root must be checked with LSTAT.');
        assert.equal(await table.count(), 0);
        assert.doesNotMatch(await folders.textContent(), /private\/denied-stat/);
      } finally {
        destination.uploads.aliases.delete(home);
        delete source.uploads.homeResolution;
      }
      await refresh.click();
      await oneSided.waitFor();
    };
    await workspace.getByRole('button', { name: '폴더 비교', exact: true }).click();
    await oneSided.waitFor();
    assert.equal(await sync.count(), 0);
    await checkRoots();
    await filter.selectOption({ label: '왼쪽에만 있음' });
    await folders.getByText('이 조건에 해당하는 항목이 없습니다.', { exact: true }).waitFor();
    await filter.selectOption({ label: '오른쪽에만 있음' });
    await oneSided.waitFor();
    assert.equal(await table.getByRole('rowheader').count(), 1);
    await filter.selectOption('all');
    assert.equal(await row('문서/보고서.txt').count(), 0);
    await folders.getByRole('checkbox', { name: '하위 폴더 포함', exact: true }).check();
    await row('문서/보고서.txt').getByText('크기·수정 시각 일치', { exact: true }).waitFor();
    assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['상대 경로', '비교 결과', '왼쪽', '오른쪽']);
    assert.equal(await sync.count(), 0);
    await checkRoots();
    const mismatch = row(name);
    await mismatch.getByText('크기·수정 시각 일치', { exact: true }).waitFor();
    await mismatch.getByRole('button', { name: name + ' 내용 비교', exact: true }).click();
    await mismatch.getByText('내용 다름', { exact: true }).waitFor();
    await filter.selectOption('issues');
    await mismatch.getByText('SHA-256', { exact: true }).click();
    assert.deepEqual(await mismatch.locator('details dt').allTextContents(), ['왼쪽', '오른쪽']);
    assert.deepEqual(await mismatch.locator('details dd code').allTextContents(), [
      digest, createHash('sha256').update(fixture.data).digest('hex'),
    ]);
    await oneSided.waitFor();
    await folders.screenshot({ path: path.join(root, 'sftp-pair-folders.png') });
    try {
      await page.setViewportSize({ width: 380, height: 720 });
      await mismatch.scrollIntoViewIfNeeded();
      assert.ok(await folders.evaluate(el => {
        const list = el.querySelector('.files-compare-results');
        return el.scrollWidth <= el.clientWidth && list.scrollWidth <= list.clientWidth && list.scrollHeight <= list.clientHeight + 1;
      }), 'The folder results and expanded hashes fit a narrow window.');
      await folders.screenshot({ path: path.join(root, 'sftp-pair-folders-narrow.png') });
    } finally {
      await page.setViewportSize(viewport);
    }
    await closeDialog(folders);
    await verifySftpPairQueue(page, left, right, destination.uploads, source.uploads, name, returnName);

    await left.getByRole('button', { name: '문서', exact: true }).click();
    await left.getByText('보고서.txt', { exact: true }).waitFor();
    await pair.click();
    await remote.getByText(returnName, { exact: true }).waitFor();
    assert.equal(await pair.getAttribute('aria-pressed'), 'false');
    assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport');
    await pair.click();
    await left.getByText('보고서.txt', { exact: true }).waitFor();
    await right.getByText(returnName, { exact: true }).waitFor();
    for (const server of [source, destination]) {
      assert.equal(server.stats.passwords, 1, 'Use the two authenticated sessions without signing in again.');
      assert.equal(server.stats.subsystem, 1, 'Reuse each SFTP channel.');
    }
    assert.equal(source.stats.ptys.length, 1);
    assert.equal(destination.stats.ptys.length, 0);

    await tool('터미널').click();
    const closeTerminal = page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ });
    page.once('dialog', confirmation => confirmation.accept());
    await closeTerminal.click();
    await closeTerminal.waitFor({ state: 'detached' });
    await tool('파일 탐색').click();
    await pair.waitFor({ state: 'detached' });
    await left.waitFor({ state: 'detached' });
    await right.waitFor({ state: 'detached' });
    await shared.waitFor({ state: 'detached' });
    await remote.getByText('보고서.txt', { exact: true }).waitFor();
    assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport/문서');
    await workspace.getByRole('button', { name: 'SFTP 연결 끊기', exact: true }).click();
    await verifyHopsClosed(source, destination);
  } finally {
    await source.close();
  }
}

async function verifyStandaloneAndLinkedSftp(page, server, profileName) {
  const passwordsBefore = server.stats.passwords;
  const subsystemsBefore = server.stats.subsystem;
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
  const shared = workspace.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true });
  const disconnect = workspace.getByRole('button', { name: 'SFTP 연결 끊기', exact: true });
  await workspace.getByRole('button', { name: 'SSH 호스트 키 확인' }).click();
  await workspace.getByLabel('SSH 암호', { exact: true }).fill(password);
  await workspace.getByLabel('운영 환경 확인').fill('PROD');
  await workspace.getByRole('button', { name: 'SFTP 연결', exact: true }).click();
  await remote.getByRole('button', { name: '문서', exact: true }).click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  await ssh.getByRole('button', { name: '지문 확인' }).click();
  await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
  await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  const home = '/home/stackport';
  const paths = ['.', '', home + '/대시보드.txt', home + '/문서', home, ...Array(4).fill(home)];
  const propertyRequests = [];
  await withHomeResolution(server, {
    dotError: code.OP_UNSUPPORTED, missingTypeBits: true, propertyRequests, denyStatOnce: home + '/문서',
  }, paths, async () => {
    await ssh.getByRole('button', { name: '연결', exact: true }).click();
    await shared.waitFor();
    const entry = name => remote.getByRole('row').filter({ hasText: name });
    const tryFolder = name => entry(name).getByRole('button', { name: name + ' 폴더로 열어 보기', exact: true });
    for (const name of ['문서', '대시보드.txt', '정리']) {
      await tryFolder(name).waitFor();
      await entry(name).getByRole('button', { name: name + ' 속성', exact: true }).waitFor();
      assert.equal(await entry(name).getByRole('button').count(), 2, 'Unknown entries only allow properties and opening as a folder.');
      assert.equal(await entry(name).locator('[draggable="true"], [data-native-upload-target], input[type="checkbox"]').count(), 0);
    }
    assert.equal(await remote.getByRole('button', { name: / 폴더로 열어 보기$/ }).count(), 3);
    await entry('정리').getByText('0750 · 42/9', { exact: true }).waitFor();
    for (const name of ['알려진 링크', '명명된 파이프']) {
      await entry(name).waitFor();
      await entry(name).getByRole('button', { name: name + ' 속성', exact: true }).waitFor();
      assert.equal(await entry(name).getByRole('button').count(), 1);
    }
    await tryFolder('문서').scrollIntoViewIfNeeded();
    await remote.screenshot({ path: path.join(root, 'sftp-unknown-types.png') });

    const address = remote.getByLabel('원격 파일 경로');
    const error = remote.getByRole('alert').filter({ hasText: /\(OPENDIR\)/ });
    await tryFolder('대시보드.txt').click();
    await error.waitFor();
    assert.equal(await address.inputValue(), home);
    await tryFolder('대시보드.txt').waitFor();
    await tryFolder('문서').click();
    await remote.getByText('보고서.txt', { exact: true }).waitFor();
    await error.waitFor({ state: 'detached' });
    assert.equal(await address.inputValue(), home + '/문서');
    await remote.getByRole('button', { name: '원격 파일 상위 폴더', exact: true }).click();
    await tryFolder('문서').waitFor();
    assert.equal(await address.inputValue(), home);
    await verifyEntryProperties(page, remote, propertyRequests, home);
    assert.equal(await address.inputValue(), home);
  });
  assert.equal(server.stats.passwords - passwordsBefore, 2, 'Only one login for each of the standalone and terminal connections.');
  assert.equal(server.stats.subsystem - subsystemsBefore, 2);

  // These two file panes share a profile but have different live sessions and directories.
  // Hide each tool in turn so a no-op on the currently selected tab cannot pass.
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  const group = explorer.locator('#explorer-sessions');
  const row = name => group.getByRole('button', { name, exact: true });
  const tools = page.getByRole('navigation', { name: '작업 도구', exact: true });
  const tool = name => tools.getByRole('button', { name, exact: true });
  const tab = page.getByRole('tab', { name: /^SSH \d+ · /, selected: true });
  const tabId = await tab.getAttribute('id');
  const number = (await tab.getAttribute('aria-label')).match(/^SSH (\d+) · /)[1];
  const terminal = row(`SSH ${number} · ${profileName} 탭으로 이동`);
  const standalone = row(`SFTP · ${profileName} 파일 탐색으로 이동`);
  const linked = row(`SFTP ${number} · ${profileName} 파일 탐색으로 이동`);
  for (const item of [terminal, standalone, linked]) {
    await item.waitFor();
    await item.getByText('PROD', { exact: true }).waitFor();
  }
  assert.equal(await explorer.getByRole('button', { name: '열린 세션', exact: true }).getAttribute('aria-expanded'), 'true');
  assert.doesNotMatch(await group.evaluate(node => node.outerHTML),
    /stackport@|127\.0\.0\.1|fixture-sftp-password|\/home\/stackport|보고서\.txt|대시보드\.txt/i);
  await group.scrollIntoViewIfNeeded();
  await explorer.screenshot({ path: path.join(root, 'explorer-sessions-live.png') });
  const shells = server.stats.ptys.length;
  await tool('터미널').click();
  await tool('데이터베이스').click();
  await tab.waitFor({ state: 'hidden' });
  await terminal.click();
  await tab.waitFor();
  assert.equal(await tab.getAttribute('id'), tabId);
  assert.equal(await ssh.count(), 0);

  await tool('파일 탐색').click();
  await tool('데이터베이스').click();
  await workspace.waitFor({ state: 'hidden' });
  await standalone.click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await shared.count(), 0);
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport/문서');
  await linked.click();
  await shared.waitFor();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport');
  assert.equal(await tab.getAttribute('id'), tabId);
  assert.equal(server.stats.ptys.length, shells, 'Returning to an open tab must not launch another shell.');
  assert.equal(server.stats.passwords - passwordsBefore, 2, 'Navigating sessions must reuse both logins.');
  assert.equal(server.stats.subsystem - subsystemsBefore, 2, 'Navigating sessions must reuse both SFTP channels.');

  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
  await shared.waitFor({ state: 'detached' });
  await terminal.waitFor({ state: 'detached' });
  await linked.waitFor({ state: 'detached' });
  await standalone.waitFor();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await remote.getByRole('button', { name: '터미널에 경로 입력', exact: true }).count(), 0,
    'A restored standalone SFTP connection must not target the closed SSH tab.');
  await remote.getByRole('button', { name: '원격 파일 새로고침' }).click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), '/home/stackport/문서');
  assert.equal(server.stats.passwords - passwordsBefore, 2);
  assert.equal(server.stats.subsystem - subsystemsBefore, 2);
  await disconnect.click();
  await disconnect.waitFor({ state: 'detached' });
  await standalone.waitFor({ state: 'detached' });
}

async function waitForSshDisconnect(server) {
  for (let attempt = 0; server.clients.size && attempt < 50; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(server.clients.size, 0, 'The interactive SSH transport should be closed.');
}

async function confirmAuthBanner(prompt, action = '계속') {
  const title = prompt.getByText('SSH 서버 공지', { exact: true });
  await title.waitFor();
  assert.ok((await prompt.innerText()).replaceAll('\r', '').includes(authBanner.replaceAll('\r', '')));
  assert.equal(await prompt.locator('input, b').count(), 0, 'The SSH banner is text only, never a request for input.');
  if (action === '취소') await prompt.screenshot({ path: path.join(root, 'ssh-server-banner.png') });
  await prompt.getByRole('button', { name: action, exact: true }).click();
  await title.waitFor({ state: 'detached' });
}

async function verifySecondFactorSftp(page, command, server, keyFile, showBanner = false) {
  const { stats } = server;
  const files = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = files.getByRole('region', { name: '원격 파일', exact: true });
  const prompt = page.getByRole('dialog', { name: 'SSH 대화형 인증', exact: true });
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const listing = remote.getByText('대시보드.txt', { exact: true });
  const test = button(files, '연결 테스트');
  const connect = button(files, 'SFTP 연결');
  const confirmation = files.getByLabel('운영 환경 확인', { exact: true });
  const secret = files.getByLabel('SSH 암호', { exact: true });
  const before = { ...stats, terminals: stats.ptys.length };
  async function answer(request, action = 'submit') {
    if (showBanner) await confirmAuthBanner(prompt);
    const code = prompt.getByLabel('확인 코드:', { exact: true });
    await code.waitFor();
    assert.equal(stats.interactiveRequests, before.interactiveRequests + request);
    assert.ok((await prompt.innerText()).includes('stackport@127.0.0.1:' + server.port));
    assert.equal(await code.evaluate(input => input.type), 'password');
    assert.ok(!(await code.inputValue()), 'A new prompt must never reuse a password, key passphrase or previous code.');
    if (action === 'cancel') await button(prompt, '취소').click();
    else {
      await code.fill(challengeCode(stats.interactiveRequests));
      await button(prompt, '응답 보내기').click();
    }
    await prompt.waitFor({ state: 'detached' });
  }

  // A partial first step without consent to continue and a rejected first step with
  // consent both stop, even though the fixture advertises the same remaining method.
  stats.requireSecondAfter = 'password';
  await files.getByLabel('인증 방식').selectOption('password');
  await secret.fill(password);
  await confirmation.fill('PROD');
  await connect.click();
  await files.getByRole('alert').filter({ hasText: '암호 + 서버 대화형 인증' }).waitFor();
  await waitForSshDisconnect(server);
  await files.getByLabel('인증 방식').selectOption('password_interactive');
  await secret.fill('incorrect-fixture-password');
  await confirmation.fill('PROD');
  await connect.click();
  await files.getByRole('alert').filter({ hasText: '인증을 거부' }).waitFor();
  await waitForSshDisconnect(server);
  assert.equal(stats.interactiveRequests, before.interactiveRequests);
  assert.equal(stats.passwords, before.passwords + 2);

  await secret.fill(password);
  await confirmation.fill('PROD');
  await connect.click();
  await answer(1, 'cancel');
  await files.getByText(/대화형 인증.*취소/).waitFor();
  await waitForSshDisconnect(server);
  assert.equal(stats.interactiveAnswers, before.interactiveAnswers);
  assert.equal(stats.subsystem, before.subsystem);

  await secret.fill(password);
  await confirmation.fill('PROD');
  await test.click();
  await answer(2);
  await files.getByText('SFTP 연결 테스트를 통과했습니다.', { exact: true }).waitFor();
  await waitForSshDisconnect(server);
  await secret.fill(password);
  await confirmation.fill('PROD');
  await connect.click();
  await answer(3);
  await listing.waitFor();
  assert.equal(stats.passwords, before.passwords + 5);
  assert.equal(stats.subsystem, before.subsystem + 2);
  assert.equal(stats.ptys.length, before.terminals);
  assert.equal(stats.interactiveAnswers, before.interactiveAnswers + 2);
  await button(files, 'SFTP 연결 끊기').click();
  await waitForSshDisconnect(server);

  stats.requireSecondAfter = 'publickey';
  await button(page.getByRole('navigation', { name: '작업 도구', exact: true }), '터미널').click();
  await button(page, 'SSH 연결').click();
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  assert.ok(await ssh.getByLabel('파일 탐색 함께 열기').isChecked());
  await ssh.getByLabel('호스트 또는 IP').fill('127.0.0.1');
  await ssh.getByLabel('포트', { exact: true }).fill(String(server.port));
  await ssh.getByLabel('사용자 이름').fill('stackport');
  await button(ssh, '지문 확인').click();
  await ssh.getByLabel('SSH 인증 방식').selectOption('private_key_interactive');
  assert.equal(await ssh.getByLabel('연결이 끊기면 자동 재연결').count(), 0);
  await ssh.screenshot({ path: path.join(root, 'ssh-key-second-factor.png') });
  await ssh.getByLabel('개인 키 파일 경로').fill(keyFile);
  await ssh.getByLabel('개인 키 암호 (선택)').fill(passphrase);
  const transports = stats.transports;
  await button(ssh, '연결').click();
  await answer(4);
  await page.locator('[role=tabpanel]:visible .xterm-rows').getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await files.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  await listing.waitFor();
  assert.equal(stats.signatures, before.signatures + 1);
  assert.equal(stats.ptys.length, before.terminals + 1);
  assert.equal(stats.subsystem, before.subsystem + 3);
  assert.equal(stats.transports, transports + 1);
  assert.equal(server.clients.size, 1);

  // Refusal of a second shared subsystem must not sign again or replay the OTP.
  await button(files, 'SFTP 연결 끊기').click();
  stats.sharedSftpFailure = 'reject';
  await button(files, 'SSH 세션의 SFTP 다시 열기').click();
  await button(files, '별도 SFTP 연결').click();
  assert.equal(stats.sharedSftpFailures, before.sharedSftpFailures + 1);
  assert.equal(stats.transports, transports + 1);
  assert.equal(stats.signatures, before.signatures + 1);
  assert.equal(stats.interactiveRequests, before.interactiveRequests + 4);
  const separate = page.getByRole('dialog', { name: '별도 SFTP 연결', exact: true });
  await button(separate, 'SSH 호스트 키 확인').click();
  await separate.getByLabel('인증 방식').waitFor();
  assert.equal(await separate.getByLabel('인증 방식').inputValue(), 'private_key_interactive');
  const keyPath = separate.getByLabel('개인 키 파일 경로');
  const keySecret = separate.getByLabel('개인 키 암호 (선택)');
  assert.ok(!(await keyPath.inputValue()) && !(await keySecret.inputValue()));
  await keyPath.fill(keyFile);
  await keySecret.fill(passphrase);
  await button(separate, 'SFTP 연결').click();
  await answer(5);
  await files.getByText('터미널과 별도 연결', { exact: true }).waitFor();
  await listing.waitFor();
  assert.equal(stats.signatures, before.signatures + 2);
  assert.equal(stats.interactiveAnswers, before.interactiveAnswers + 4);
  assert.equal(server.clients.size, 2);
  async function closeShell() {
    page.once('dialog', confirmation => confirmation.accept());
    await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
    await waitForSshDisconnect(server);
  }
  await closeShell();

  // Terminal-only mode chooses its method before inspecting the key.
  stats.sharedSftpFailure = '';
  stats.requireSecondAfter = 'password';
  const subsystems = stats.subsystem;
  await button(page, 'SSH 운영 파일 서버 연결').click();
  await ssh.getByLabel('파일 탐색 함께 열기').uncheck();
  await ssh.getByLabel('SSH 인증 방식').selectOption('password_interactive');
  await button(ssh, '지문 확인').click();
  await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
  await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  await button(ssh, '연결').click();
  await answer(6);
  await page.locator('[role=tabpanel]:visible .xterm-rows').getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  assert.equal(stats.ptys.length, before.terminals + 2);
  assert.equal(stats.passwords, before.passwords + 6);
  assert.equal(stats.interactiveAnswers, before.interactiveAnswers + 5);
  assert.equal(stats.subsystem, subsystems);
  const audit = await command('list_audit_events', { before: null });
  const recovery = await command('get_workspace_resume');
  const view = await page.evaluate(() => [document.body.innerText, ...Array.from(document.querySelectorAll('input'), input => input.value)]);
  const output = JSON.stringify([audit, recovery, view]);
  for (const value of [password, passphrase, 'fixture-once-', 'incorrect-fixture-password']) {
    assert.ok(!output.includes(value), 'First and second factors must not persist in the UI, audit or workspace recovery state.');
  }
  await closeShell();
  stats.requireSecondAfter = '';
  if (showBanner) {
    // The first factor can suffice on some hosts. No OTP is invented, but
    // cancelling their real login banner must still stop before PTY setup.
    await button(page, 'SSH 운영 파일 서버 연결').click();
    await button(ssh, '지문 확인').click();
    await ssh.getByLabel('SSH 인증 방식').selectOption('password_interactive');
    await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await button(ssh, '연결').click();
    await confirmAuthBanner(prompt, '취소');
    await ssh.getByText(/대화형 인증.*취소/).waitFor();
    await waitForSshDisconnect(server);
    assert.equal(stats.interactiveRequests, before.interactiveRequests + 6);
    assert.equal(stats.ptys.length, before.terminals + 2);
    assert.equal(stats.subsystem, subsystems);
  }
}

async function verifyNativeInteractiveSftp(page, command, server) {
  const { stats } = server;
  stats.interactiveMode = 'explicit';
  const files = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = files.getByRole('region', { name: '원격 파일', exact: true });
  const prompt = page.getByRole('dialog', { name: 'SSH 대화형 인증', exact: true });
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const submit = button(prompt, '응답 보내기');
  const field = name => prompt.getByLabel(name, { exact: true });
  const endpoint = 'stackport@127.0.0.1:' + server.port;
  const noConnection = () => waitForSshDisconnect(server);

  async function answer(request, action = 'submit') {
    await confirmAuthBanner(prompt);
    await prompt.getByText('접속 안내', { exact: true }).waitFor();
    await button(prompt, '계속').waitFor();
    assert.ok((await prompt.innerText()).includes(endpoint));
    assert.ok((await prompt.innerText()).includes(challengeBanner));
    assert.equal(await prompt.locator('input').count(), 0);
    assert.equal(stats.interactiveRequests, request);
    await button(prompt, '계속').click();
    const account = field('계정 별칭:');
    const secret = field('인증 암호:');
    await account.waitFor();
    assert.ok((await prompt.innerText()).includes('계정 별칭과 인증 암호를 입력하세요.'));
    assert.equal(await account.evaluate(input => input.type), 'text');
    assert.equal(await secret.evaluate(input => input.type), 'password');
    assert.ok(!(await account.inputValue()) && !(await secret.inputValue()), 'Never prefill a new challenge.');
    if (action === 'cancel') {
      const viewport = page.viewportSize();
      try {
        await prompt.screenshot({ path: path.join(root, 'ssh-interactive.png') });
        await page.setViewportSize({ width: 380, height: 430 });
        await submit.scrollIntoViewIfNeeded();
        assert.ok(await prompt.evaluate(dialog => {
          const box = dialog.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
            && dialog.scrollWidth <= dialog.clientWidth;
        }), 'Keep the challenge inside a short viewport.');
        await prompt.screenshot({ path: path.join(root, 'ssh-interactive-narrow.png') });
      } finally {
        await page.setViewportSize(viewport);
      }
    }
    await account.fill(challengeAccount);
    await secret.fill(challengeSecret);
    if (action === 'disconnect') {
      assert.equal(server.clients.size, 1);
      for (const client of server.clients) client.end();
    } else if (action === 'cancel') {
      await button(prompt, '취소').click();
    } else {
      await submit.click();
      const code = field('확인 코드:');
      await code.waitFor();
      assert.equal(await account.count(), 0);
      assert.equal(await secret.count(), 0);
      assert.equal(await code.evaluate(input => input.type), 'password');
      assert.ok(!(await code.inputValue()));
      await code.fill(challengeCode(request));
      await submit.click();
    }
    await prompt.waitFor({ state: 'detached' });
  }

  const test = button(files, '연결 테스트');
  const connect = button(files, 'SFTP 연결');
  const confirmation = files.getByLabel('운영 환경 확인', { exact: true });
  await files.getByLabel('인증 방식').selectOption('keyboard_interactive');
  assert.equal(await files.getByLabel('SSH 암호', { exact: true }).count(), 0);
  assert.ok(await test.isDisabled());
  await confirmation.fill('PROD');
  await connect.click();
  await answer(1, 'cancel');
  await files.getByText(/대화형 인증.*취소/).waitFor();
  await noConnection();
  assert.equal(stats.interactiveAnswers, 0);
  assert.equal(stats.subsystem, 0);

  await confirmation.fill('PROD');
  await test.click();
  await answer(2);
  await files.getByText('SFTP 연결 테스트를 통과했습니다.', { exact: true }).waitFor();
  await noConnection();
  assert.equal(stats.subsystem, 1);
  assert.equal(stats.ptys.length, 0);

  await confirmation.fill('PROD');
  await connect.click();
  await answer(3);
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(stats.subsystem, 2);
  assert.equal(stats.ptys.length, 0);
  await button(files, 'SFTP 연결 끊기').click();
  await noConnection();

  await button(page.getByRole('navigation', { name: '작업 도구', exact: true }), '터미널').click();
  await button(page, 'SSH 연결').click();
  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  assert.ok(await ssh.getByLabel('파일 탐색 함께 열기').isChecked());
  await ssh.getByLabel('호스트 또는 IP').fill('127.0.0.1');
  await ssh.getByLabel('포트', { exact: true }).fill(String(server.port));
  await ssh.getByLabel('사용자 이름').fill('stackport');
  await button(ssh, '지문 확인').click();
  await ssh.getByLabel('SSH 인증 방식').selectOption('keyboard_interactive');
  await button(ssh, '연결').click();
  await answer(4);
  await page.locator('[role=tabpanel]:visible .xterm-rows').getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  await files.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  assert.equal(stats.passwords, 0);
  assert.equal(stats.interactiveRequests, 4);
  assert.equal(stats.interactiveAnswers, 6);
  assert.equal(stats.ptys.length, 1);
  assert.equal(stats.subsystem, 3);
  assert.equal(server.clients.size, 1, 'Reuse the SSH transport for the linked SFTP tab.');
  const audit = await command('list_audit_events', { before: null });
  const recovery = await command('get_workspace_resume');
  const view = await page.evaluate(() => [document.body.innerText, ...Array.from(document.querySelectorAll('input'), input => input.value)]);
  assert.equal(audit.events.some(event => event.operation === 'ssh.credential.save'), false);
  const output = JSON.stringify([audit, recovery, view]);
  for (const secret of [challengeAccount, challengeSecret, 'fixture-once-']) {
    assert.ok(!output.includes(secret), 'Interactive answers must not appear in the UI, audit or workspace recovery state.');
  }
  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
  await noConnection();

  // Closing the server while the user is typing must abandon the challenge without submitting it.
  await button(page, 'SSH 운영 파일 서버 연결').click();
  assert.ok(await ssh.getByLabel('파일 탐색 함께 열기').isChecked());
  await button(ssh, '지문 확인').click();
  await ssh.getByLabel('SSH 인증 방식').selectOption('keyboard_interactive');
  await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  const transportsBefore = stats.transports;
  await button(ssh, '연결').click();
  await answer(5, 'disconnect');
  await ssh.getByRole('alert').filter({ hasText: /대화형 인증 중 SSH 연결이 종료되었습니다/ }).waitFor();
  await noConnection();
  assert.equal(stats.transports, transportsBefore + 1);
  assert.equal(stats.interactiveRequests, 5);
  assert.equal(stats.interactiveAnswers, 6);
  assert.equal(stats.ptys.length, 1);
  assert.equal(stats.subsystem, 3);
  const remaining = await page.evaluate(() => [document.body.innerText, ...Array.from(document.querySelectorAll('input'), input => input.value)]);
  assert.ok(!remaining.some(text => text.includes(challengeAccount) || text.includes(challengeSecret)));

  // A manual retry asks again. Rejected SFTP cannot replay the completed shell authentication.
  stats.sharedSftpFailure = 'reject';
  try {
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await button(ssh, '연결').click();
    await answer(6);
    const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
    await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
    await files.getByText(/별도 SFTP 연결을 선택해 서버 대화형 인증을 다시 진행하세요\./).waitFor();
    await button(files, '별도 SFTP 연결').waitFor();
    await page.locator('[role=tabpanel]:visible .xterm-helper-textarea').focus();
    await page.keyboard.press('Enter');
    await shell.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
    assert.equal(stats.transports, transportsBefore + 2, 'No new SSH transport after the shared SFTP request failed.');
    assert.equal(stats.sharedSftpFailures, 1);
    assert.equal(stats.interactiveRequests, 6);
    assert.equal(stats.interactiveAnswers, 8);
    assert.equal(stats.passwords, 0);
    assert.equal(stats.ptys.length, 2);
    assert.equal(stats.subsystem, 4);
    assert.equal(server.clients.size, 1);
    assert.equal(await prompt.count(), 0);
    await button(files, '별도 SFTP 연결').click();
    const separate = page.getByRole('dialog', { name: '별도 SFTP 연결', exact: true });
    await button(separate, 'SSH 호스트 키 확인').click();
    assert.equal(await separate.getByLabel('인증 방식').inputValue(), 'keyboard_interactive');
    assert.equal(await separate.getByLabel('SSH 암호', { exact: true }).count(), 0);
    assert.equal(await separate.getByLabel('운영 환경 확인').inputValue(), '');
    await separate.getByLabel('운영 환경 확인').fill('PROD');
    await button(separate, 'SFTP 연결').click();
    await answer(7);
    await files.getByText('터미널과 별도 연결', { exact: true }).waitFor();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
    assert.equal(server.clients.size, 2);
    assert.equal(stats.interactiveAnswers, 10);
    assert.equal(stats.passwords, 0);
    assert.equal(stats.subsystem, 5);
    page.once('dialog', confirmation => confirmation.accept());
    await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
    await noConnection();
  } finally {
    stats.sharedSftpFailure = '';
  }
}

async function verifyInteractivePasswordAndFullLayout(page, command, profile, server) {
  const connection = { profile, confirmation: 'PROD', authentication: { kind: 'password', password } };
  const subsystems = server.stats.subsystem;
  server.stats.interactiveMode = 'mfa';
  await assert.rejects(command('open_sftp', connection), /추가 SSH 인증/);
  assert.equal(server.stats.interactiveRequests, 1);
  assert.equal(server.stats.interactiveAnswers, 0);
  assert.equal(server.stats.subsystem, subsystems);

  server.stats.interactiveMode = 'password';
  const standalone = await command('open_sftp', connection);
  assert.equal(standalone.directory.path, '/home/stackport');
  await command('close_sftp', { id: standalone.id });

  const split = page.getByRole('group', { name: '화면 배치', exact: true });
  await split.getByText('배치 설정', { exact: true }).click();
  await split.getByRole('button', { name: '2×2 배치', exact: true }).click();
  const area = split.getByLabel('편집할 영역', { exact: true });
  const tool = split.getByLabel('영역에 표시할 도구', { exact: true });
  const current = await area.locator('option').evaluateAll(options => options.map(option => option.value));
  assert.equal(current.length, 4);
  await area.selectOption('files');
  await tool.selectOption(['workspace', 'network', 'rdp'].find(name => !current.includes(name)));
  await split.getByText('배치 설정', { exact: true }).click();

  const ssh = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  await page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
  await ssh.getByRole('button', { name: '지문 확인' }).click();
  await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  await ssh.getByLabel('SSH 암호', { exact: true }).fill(password);
  await ssh.getByRole('button', { name: '연결', exact: true }).click();
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows');
  if (process.env.STACKPORT_TEST_SFTP_DIRECTORY_SCREENSHOT) {
    await shell.waitFor();
    await page.getByRole('region', { name: '원격 파일', exact: true }).getByText('대시보드.txt', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(path.dirname(process.env.STACKPORT_TEST_SFTP_DIRECTORY_SCREENSHOT), 'ssh-full-layout.png') });
  }
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  const workspace = page.getByRole('region', { name: '파일 탐색', exact: true });
  const remote = workspace.getByRole('region', { name: '원격 파일', exact: true });
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  await workspace.getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  assert.ok(await shell.evaluate(rows => {
    const pane = rows.closest('.terminal-body').getBoundingClientRect();
    const first = rows.firstElementChild.getBoundingClientRect();
    const last = rows.lastElementChild.getBoundingClientRect();
    return rows.children.length >= 2 && first.top >= pane.top && last.bottom <= pane.bottom + 1;
  }), 'The SSH output and cursor must fit within the short pane before the user scrolls');
  await page.locator('[role=tabpanel]:visible .xterm-helper-textarea').focus();
  await page.keyboard.press('Enter');
  await shell.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
  const expectedTools = ['files', 'network', 'rdp', 'terminal', 'workspace'];
  await page.waitForFunction(async expected => {
    const record = await window.__TAURI_INTERNALS__.invoke('get_workspace_resume');
    const collect = layout => layout.kind === 'tool' ? [layout.tool] : [...collect(layout.first), ...collect(layout.second)];
    return record.state && collect(record.state.layout).sort().join(',') === expected.join(',');
  }, expectedTools);
  assert.equal(server.stats.interactiveRequests, 3);
  assert.equal(server.stats.interactiveAnswers, 2);
  assert.equal(server.stats.subsystem, subsystems + 2);

  await split.getByText('배치 설정', { exact: true }).click();
  assert.deepEqual(await area.locator('option').evaluateAll(options => options.map(option => option.value).sort()), expectedTools);
  await area.selectOption('files');
  await split.getByRole('button', { name: '영역 닫기', exact: true }).click();
  await split.getByText('배치 설정', { exact: true }).click();
  await workspace.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'SSH 원격 파일 보기', exact: true }).click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  await shell.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  assert.equal(server.stats.subsystem, subsystems + 2, 'Showing the file area again should reuse the existing SFTP channel.');
  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
  await shell.waitFor({ state: 'detached' });
}

async function verifyRemoteDirectoryFollow(page, remote) {
  const follow = remote.getByRole('checkbox', { name: '터미널 경로 따라가기' });
  const address = remote.getByLabel('원격 파일 경로');
  const tools = page.getByRole('navigation', { name: '작업 도구' });
  const terminal = tools.getByRole('button', { name: '터미널', exact: true });
  const files = tools.getByRole('button', { name: '파일 탐색', exact: true });
  const rows = page.locator('[role=tabpanel]:visible .xterm-rows');
  const input = page.locator('[role=tabpanel]:visible .xterm-helper-textarea');
  await follow.check();
  const waiting = remote.getByRole('status').getByText('같은 SSH 연결의 활성 터미널 경로를 기다리는 중');
  await waiting.waitFor();

  await page.getByRole('button', { name: 'SSH 운영 파일 서버 연결', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  await dialog.getByLabel('파일 탐색 함께 열기').uncheck();
  await dialog.getByRole('button', { name: '지문 확인' }).click();
  await dialog.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
  await dialog.getByRole('button', { name: '연결', exact: true }).click();
  await rows.getByText(/password:/).waitFor();
  await input.focus();
  await page.keyboard.type(password);
  await page.keyboard.press('Enter');
  await rows.getByText('SFTP_FOLLOW_SHELL_READY').waitFor();
  await page.keyboard.press('Enter');
  await rows.getByText('SFTP_FOLLOW_PATH_REPORTED').waitFor();
  await files.click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  assert.equal(await address.inputValue(), '/home/stackport/문서');
  await remote.getByRole('button', { name: '원격 파일 뒤로', exact: true }).click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();

  await terminal.click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: /SSH 1 .*터미널 닫기/ }).click();
  await page.getByRole('tab', { name: /SSH 1/ }).waitFor({ state: 'detached' });
  await files.click();
  await waiting.waitFor();
  assert.equal(await address.inputValue(), '/home/stackport');
  await follow.uncheck();
}

async function verifyPermissions(page, remote, uploads, method) {
  const rootPath = '/home/stackport';
  const names = ['권한 시험.txt', '권한 거부.txt', '권한 미지원.txt', '권한 미반영.txt', '권한 경합.txt', '소유자 거부.txt', '권한 링크'];
  const folder = '소유자 시험 폴더';
  const toPath = name => `${rootPath}/${name}`;
  const start = uploads.permissionRequests.length;
  const original = Buffer.from('permission fixture contents');
  for (const name of names) {
    uploads.files.set(toPath(name), { data: Buffer.from(original), attrs: { ...file('').attrs, size: original.length } });
  }
  uploads.files.get(toPath('권한 링크')).attrs.mode = 0o120777;
  uploads.comparisonDirectories.set(toPath(folder), []);
  const refresh = remote.getByRole('button', { name: '원격 파일 새로고침', exact: true });
  const action = name => remote.getByRole('button', { name: `${name} 권한 변경`, exact: true });
  const row = name => remote.getByRole('row').filter({ has: page.getByRole('button', { name: `${name} 권한 변경`, exact: true }) });
  const dialog = page.getByRole('dialog', { name: '원격 권한·소유자 변경', exact: true });
  const confirm = dialog.getByRole('textbox', { name: '운영 환경 변경 확인', exact: true });
  const permission = dialog.getByRole('textbox', { name: '새 Unix 권한', exact: true });
  const uid = dialog.getByRole('textbox', { name: '새 UID', exact: true });
  const apply = dialog.getByRole('button', { name: '변경 적용', exact: true });
  const open = name => action(name).click();
  await refresh.click();
  await remote.getByText('권한 링크', { exact: true }).waitFor();
  assert.equal(await action('권한 링크').count(), 0);
  await open('권한 시험.txt');
  assert.equal(await permission.inputValue(), '0640');
  await permission.fill('2750');
  assert.equal(await apply.isEnabled(), false);
  await confirm.fill('PROD');
  await permission.fill('8800');
  assert.equal(await apply.isEnabled(), false);
  await permission.fill('2750');
  await apply.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(uploads.files.get(toPath('권한 시험.txt')).attrs.mode, 0o102750);
  assert.deepEqual(uploads.files.get(toPath('권한 시험.txt')).data, original);
  await row('권한 시험.txt').getByText('2750 · 42/9', { exact: true }).waitFor();

  await open(folder);
  await dialog.getByRole('combobox', { name: '변경할 속성', exact: true }).selectOption('owner');
  await confirm.fill('PROD');
  await uid.fill('4294967295');
  assert.equal(await apply.isEnabled(), false);
  await uid.fill('99');
  await apply.click();
  await dialog.waitFor({ state: 'hidden' });
  await row(folder).getByText('0750 · 99/9', { exact: true }).waitFor();
  assert.deepEqual(uploads.permissionRequests.slice(start, start + 2), [
    { path: toPath('권한 시험.txt'), method, mode: 0o2750, uid: undefined, gid: undefined },
    { path: toPath(folder), method, mode: undefined, uid: 99, gid: 9 },
  ]);

  for (const [name, reason] of [['권한 거부.txt', /변경을 거부했습니다/], ['권한 미지원.txt', /지원하지 않습니다/],
    ['권한 미반영.txt', /요청한 변경을 확인할 수 없습니다/]]) {
    await open(name);
    await permission.fill('0600');
    await confirm.fill('PROD');
    await apply.click();
    await dialog.getByRole('alert').getByText(reason).waitFor();
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(uploads.files.get(toPath(name)).attrs.mode, 0o100640);
  }
  await open('소유자 거부.txt');
  await dialog.getByRole('combobox', { name: '변경할 속성', exact: true }).selectOption('owner');
  await uid.fill('99');
  await confirm.fill('PROD');
  await apply.click();
  await dialog.getByRole('alert').getByText(/변경을 거부했습니다/).waitFor();
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  assert.equal(uploads.files.get(toPath('소유자 거부.txt')).attrs.uid, 42);
  const beforeStale = uploads.permissionRequests.length;
  await open('권한 경합.txt');
  uploads.files.get(toPath('권한 경합.txt')).attrs.gid = 125;
  await permission.fill('0600');
  await confirm.fill('PROD');
  await apply.click();
  await dialog.getByRole('alert').getByText(/목록을 읽은 뒤 변경되었습니다/).waitFor();
  assert.equal(uploads.permissionRequests.length, beforeStale);
  await dialog.getByRole('button', { name: '목록 새로고침', exact: true }).click();
  await row('권한 경합.txt').getByText('0640 · 42/125', { exact: true }).waitFor();
  for (const name of names) uploads.files.delete(toPath(name));
  uploads.comparisonDirectories.delete(toPath(folder));
  uploads.permissionDirectories.delete(toPath(folder));
  await refresh.click();
  await action('권한 시험.txt').waitFor({ state: 'hidden' });
}

async function verifyNewFolder(page, remote, uploads) {
  const parent = '/home/stackport/문서';
  const folder = '새 테스트 폴더';
  const dialog = page.getByRole('dialog', { name: '원격 새 폴더' });
  const open = () => remote.getByRole('button', { name: '새 폴더', exact: true }).click();
  const input = dialog.getByLabel('폴더 이름');
  const submit = async name => {
    await input.fill(name);
    await dialog.getByRole('button', { name: '만들기', exact: true }).click();
  };
  await open();
  await dialog.getByText(parent).waitFor();
  await submit('../밖');
  await dialog.getByRole('alert').getByText(/경로 구분자/).waitFor();
  await submit(folder);
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('status').getByText('원격 폴더 생성 완료').waitFor();
  const entry = remote.getByRole('button', { name: folder, exact: true });
  await entry.waitFor();
  await remote.getByRole('row')
    .filter({ has: page.getByRole('button', { name: folder, exact: true }) })
    .getByText(/0700/).waitFor();
  await entry.click();
  await remote.getByText('표시할 파일이 없습니다.').waitFor();
  assert.equal(await remote.getByLabel('원격 파일 경로').inputValue(), `${parent}/${folder}`);
  await remote.getByRole('button', { name: '원격 파일 상위 폴더' }).click();
  await entry.waitFor();

  await open();
  await submit(folder);
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  await submit('새 원격 파일.bin');
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  await submit('권한 제한');
  await dialog.getByRole('alert').getByText(/접근을 거부/).waitFor();
  await submit('동시 생성');
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  assert.equal(uploads.files.get(`${parent}/동시 생성`).data.toString(), 'keep');
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await entry.waitFor();
}

async function verifyRenames(page, remote, uploads) {
  const parent = '/home/stackport/문서';
  const oldFile = '새 원격 파일.bin';
  const newFile = '변경한 파일.bin';
  const oldFolder = '새 테스트 폴더';
  const newFolder = '변경한 폴더';
  const dialog = page.getByRole('dialog', { name: '원격 이름 변경' });
  const open = name => remote.getByRole('button', { name: `${name} 이름 변경`, exact: true }).click();
  const submit = async name => {
    await dialog.getByLabel('새 이름').fill(name);
    await dialog.getByRole('button', { name: '이름 변경', exact: true }).click();
  };
  const cancel = () => dialog.getByRole('button', { name: '취소', exact: true }).click();
  const error = text => dialog.getByRole('alert').getByText(text).waitFor();
  const checkSaved = async (from, to) => {
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('status').getByText('원격 이름 변경 완료').waitFor();
    await remote.getByRole('button', { name: `${to} 이름 변경`, exact: true }).waitFor();
    assert.equal(await remote.getByRole('button', { name: `${from} 이름 변경`, exact: true }).count(), 0);
  };

  const original = uploads.files.get(`${parent}/${oldFile}`);
  const originalBytes = Buffer.from(original.data);
  await open(oldFile);
  await dialog.getByText(parent).waitFor();
  await dialog.getByText(oldFile, { exact: true }).waitFor();
  await submit('../밖');
  await error(/경로 구분자/);
  await submit(oldFile);
  await error(/다른 새 이름/);
  await submit(oldFolder);
  await error(/같은 이름/);
  await submit('변경 금지.bin');
  await error(/접근을 거부/);
  await submit('이름 변경 경쟁.bin');
  await error(/같은 이름/);
  assert.equal(uploads.files.get(`${parent}/이름 변경 경쟁.bin`).data.toString(), 'keep');
  assert.deepEqual(uploads.files.get(`${parent}/${oldFile}`).data, originalBytes);
  original.attrs.mtime++;
  await submit(newFile);
  await error(/목록을 읽은 뒤 변경/);
  assert.equal(uploads.files.has(`${parent}/${newFile}`), false);
  original.attrs.mtime--;
  await cancel();
  await dialog.waitFor({ state: 'detached' });

  await open(oldFile);
  await submit(newFile);
  await checkSaved(oldFile, newFile);
  assert.equal(uploads.files.has(`${parent}/${oldFile}`), false);
  assert.deepEqual(uploads.files.get(`${parent}/${newFile}`).data, originalBytes);

  const child = { data: Buffer.from('nested file'), attrs: { ...file('').attrs, size: 11 } };
  uploads.files.set(`${parent}/${oldFolder}/하위.txt`, child);
  await open(oldFolder);
  await submit(newFolder);
  await checkSaved(oldFolder, newFolder);
  await remote.getByRole('button', { name: newFolder, exact: true }).click();
  await remote.getByText('하위.txt', { exact: true }).waitFor();
  assert.deepEqual(uploads.files.get(`${parent}/${newFolder}/하위.txt`).data, child.data);
}

async function verifyMoves(page, remote, uploads) {
  const source = '/home/stackport/문서';
  const destination = '/home/stackport/정리';
  const fileName = '변경한 파일.bin';
  const folderName = '변경한 폴더';
  const dialog = page.getByRole('dialog', { name: '원격 이동' });
  const pathInput = dialog.getByLabel('대상 폴더 경로');
  const preview = dialog.getByLabel('확인한 이동 경로');
  const move = dialog.getByRole('button', { name: '이동', exact: true });
  const up = remote.getByRole('button', { name: '원격 파일 상위 폴더' });
  const choose = name => remote.getByRole('button', { name: `${name} 다른 폴더로 이동`, exact: true });
  const check = async path => {
    await pathInput.fill(path);
    await dialog.getByRole('button', { name: '경로 확인' }).click();
  };
  const error = text => dialog.getByRole('alert').getByText(text).waitFor();
  const confirmedPath = async value => {
    await preview.filter({ hasText: value }).waitFor();
    assert.equal(await preview.textContent(), value);
  };
  const done = async name => {
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('status').getByText('원격 이동 완료').waitFor();
    await choose(name).waitFor({ state: 'detached' });
  };

  // Create a real descendant to exercise the client-side directory cycle check.
  await remote.getByRole('button', { name: '새 폴더', exact: true }).click();
  const create = page.getByRole('dialog', { name: '원격 새 폴더' });
  await create.getByLabel('폴더 이름').fill('하위 폴더');
  await create.getByRole('button', { name: '만들기', exact: true }).click();
  await remote.getByRole('button', { name: '하위 폴더', exact: true }).waitFor();
  await up.click();
  await choose(fileName).click();
  assert.equal(await move.isDisabled(), true);
  await dialog.getByText(`${source}/${fileName}`, { exact: false }).waitFor();
  await check('/missing');
  await error(/경로가 없거나/);
  assert.equal(await move.isDisabled(), true);
  uploads.aliases.set('/home/stackport/별칭', destination);
  await check('/home/stackport/별칭');
  await confirmedPath(`${destination}/${fileName}`);
  assert.equal(await pathInput.inputValue(), destination);

  const oldPath = `${source}/${fileName}`;
  const newPath = `${destination}/${fileName}`;
  const original = Buffer.from(uploads.files.get(oldPath).data);
  uploads.aliases.set(destination, '/home/stackport');
  await move.click();
  await error(/폴더 경로가 바뀌었습니다/);
  uploads.aliases.delete(destination);
  assert.equal(uploads.moves, 0);
  assert.equal(uploads.files.has(newPath), false);
  assert.deepEqual(uploads.files.get(oldPath).data, original);

  uploads.files.set(newPath, { data: Buffer.from('existing'), attrs: { ...file('').attrs, size: 8 } });
  await move.click();
  await error(/같은 이름/);
  assert.equal(uploads.moves, 0);
  assert.equal(uploads.files.get(newPath).data.toString(), 'existing');
  uploads.files.delete(newPath);

  uploads.moveCollision = true;
  await move.click();
  await error(/같은 이름/);
  assert.equal(uploads.moves, 1);
  assert.equal(uploads.files.get(newPath).data.toString(), 'keep');
  assert.deepEqual(uploads.files.get(oldPath).data, original);
  uploads.moveCollision = false;
  uploads.files.delete(newPath);

  await move.click();
  await done(fileName);
  assert.equal(uploads.files.has(oldPath), false);
  assert.deepEqual(uploads.files.get(newPath).data, original);

  await choose(folderName).click();
  const children = dialog.getByLabel('하위 대상 폴더');
  await children.selectOption({ label: folderName });
  await children.selectOption({ label: '하위 폴더' });
  await move.click();
  await error(/자기 자신이나 하위 폴더/);
  assert.equal(uploads.moves, 2);
  const parentFolder = dialog.getByRole('button', { name: '상위 폴더', exact: true });
  await parentFolder.click();
  await confirmedPath(`${source}/${folderName}/${folderName}`);
  await parentFolder.click();
  await parentFolder.waitFor();
  assert.equal(await pathInput.inputValue(), source);
  assert.equal(await move.isDisabled(), true);
  await parentFolder.click();
  await children.selectOption({ label: '정리' });
  await confirmedPath(`${destination}/${folderName}`);
  await move.click();
  await done(folderName);
  await up.click();
  await remote.getByRole('button', { name: '정리', exact: true }).click();
  await remote.getByText(fileName, { exact: true }).waitFor();
  await remote.getByRole('button', { name: folderName, exact: true }).click();
  await remote.getByText('하위.txt', { exact: true }).waitFor();
  await remote.getByRole('button', { name: '하위 폴더', exact: true }).waitFor();
  assert.equal(uploads.files.get(`${destination}/${folderName}/하위.txt`).data.toString(), 'nested file');
}

async function verifyCopies(page, remote, uploads, local) {
  const parent = '/home/stackport/정리';
  const sourceName = '변경한 파일.bin';
  const sourcePath = `${parent}/${sourceName}`;
  const targetFolder = '변경한 폴더';
  const dialog = page.getByRole('dialog', { name: '원격 파일 복사' });
  const submit = dialog.getByRole('button', { name: '복사', exact: true });
  const name = dialog.getByLabel('복사본 이름');
  const done = async () => {
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('status').getByText('원격 복사 완료', { exact: true }).waitFor();
  };
  const open = fileName => remote.getByRole('button', { name: `${fileName} 복사`, exact: true }).click();
  const noPartials = () => assert.ok(Array.from(uploads.files.keys()).every(key => !path.posix.basename(key).startsWith('.stackport-upload-')));
  const error = pattern => dialog.getByRole('alert').getByText(pattern).waitFor();
  const original = uploads.files.get(sourcePath);
  const contents = Buffer.from(original.data);
  const localFiles = fs.readdirSync(local);
  const assertCopy = target => {
    const copied = uploads.files.get(target);
    assert.deepEqual(copied.data, contents);
    assert.equal(copied.attrs.mode & 0o777, 0o600);
    assert.deepEqual(uploads.files.get(sourcePath).data, contents);
    noPartials();
  };

  await remote.getByRole('button', { name: '원격 파일 상위 폴더' }).click();
  await open(sourceName);
  assert.equal(await submit.isDisabled(), true);
  await name.fill('../밖.bin');
  await submit.click();
  await error(/경로 구분자/);
  await name.fill('동일 폴더 복사.bin');
  await submit.click();
  await done();
  await remote.getByText('동일 폴더 복사.bin', { exact: true }).waitFor();
  assertCopy(`${parent}/동일 폴더 복사.bin`);
  await page.getByText('SHA-256', { exact: true }).click();
  await page.getByText(createHash('sha256').update(contents).digest('hex'), { exact: true }).waitFor();

  await open(sourceName);
  await dialog.getByLabel('하위 대상 폴더').selectOption({ label: targetFolder });
  await dialog.getByLabel('확인한 복사 경로').filter({ hasText: `${parent}/${targetFolder}/${sourceName}` }).waitFor();
  await submit.click();
  await done();
  assertCopy(`${parent}/${targetFolder}/${sourceName}`);

  await open(sourceName);
  await name.fill('동일 폴더 복사.bin');
  await submit.click();
  await error(/같은 이름/);
  assertCopy(`${parent}/동일 폴더 복사.bin`);

  await name.fill('복사 게시 경쟁.bin');
  uploads.behavior = 'collision';
  await submit.click();
  await error(/같은 이름/);
  assert.equal(uploads.files.get(`${parent}/복사 게시 경쟁.bin`).data.toString(), 'keep');
  noPartials();

  await name.fill('복사 검증 실패.bin');
  uploads.behavior = 'corrupt';
  await submit.click();
  await error(/SHA-256/);
  assert.equal(uploads.files.has(`${parent}/복사 검증 실패.bin`), false);
  noPartials();

  await name.fill('복사 중 원본 변경.bin');
  original.changed = true;
  await submit.click();
  await error(/전송 중 변경/);
  original.changed = false;
  assert.equal(uploads.files.has(`${parent}/복사 중 원본 변경.bin`), false);
  noPartials();

  await name.fill('중단할 복사.bin');
  uploads.behavior = 'slow';
  await submit.click();
  await dialog.getByText(/KiB\/s/).waitFor();
  await dialog.getByRole('button', { name: '복사 중단', exact: true }).click();
  await dialog.getByText('복사가 중단되었습니다.', { exact: true }).waitFor();
  assert.equal(uploads.files.has(`${parent}/중단할 복사.bin`), false);
  assert.deepEqual(uploads.files.get(sourcePath).data, contents);
  assert.deepEqual(fs.readdirSync(local), localFiles);
  noPartials();
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });

  uploads.files.set(`${parent}/빈 원격 파일.txt`, { data: Buffer.alloc(0), attrs: { ...file('').attrs, size: 0 } });
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  await open('빈 원격 파일.txt');
  await name.fill('빈 복사본.txt');
  await submit.click();
  await done();
  assert.equal(uploads.files.get(`${parent}/빈 복사본.txt`).data.length, 0);
  noPartials();
}

async function verifyDeletes(page, remote, uploads) {
  const parent = '/home/stackport/정리';
  const folderName = '변경한 폴더';
  const raceFolder = '삭제 중 변경 폴더';
  const emptyFolder = '비어 있는 폴더';
  const fileName = '동일 폴더 복사.bin';
  const deniedFile = '삭제 금지.bin';
  const dialog = page.getByRole('alertdialog', { name: '원격 항목 삭제' });
  const confirm = dialog.getByLabel('운영 환경 삭제 확인');
  const submit = dialog.getByRole('button', { name: '영구 삭제', exact: true });
  const rowAction = name => remote.getByRole('button', { name: `${name} 삭제`, exact: true });
  const error = pattern => dialog.getByRole('alert').getByText(pattern).waitFor();
  const close = async () => {
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  };
  const confirmDelete = async name => {
    await rowAction(name).click();
    await confirm.fill('PROD');
    await submit.click();
  };
  const done = async name => {
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('status').getByText('원격 삭제 완료', { exact: true }).waitFor();
    await rowAction(name).waitFor({ state: 'detached' });
  };
  uploads.files.set(`${parent}/${deniedFile}`, { data: Buffer.from('keep'), attrs: { ...file('').attrs, size: 4 } });
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  await rowAction(deniedFile).waitFor();

  await rowAction(folderName).click();
  await error(/빈 폴더만 삭제/);
  assert.equal(await submit.isDisabled(), true);
  assert.equal(uploads.deletions, 0);
  assert.equal(uploads.files.get(`${parent}/${folderName}/하위.txt`).data.toString(), 'nested file');
  await close();

  await rowAction(fileName).click();
  await dialog.getByText(`${parent}/${fileName}`, { exact: false }).waitFor();
  await dialog.getByText(/파일 1개를 영구 삭제/).waitFor();
  await confirm.fill('prod');
  assert.equal(await submit.isDisabled(), true);
  await close();
  assert.equal(uploads.deletions, 0);
  const source = uploads.files.get(`${parent}/${fileName}`);

  await rowAction(fileName).click();
  await confirm.fill('PROD');
  source.attrs.mtime++;
  await submit.click();
  await error(/삭제 확인 이후 원격 항목이 변경/);
  assert.equal(uploads.deletions, 0);
  assert.deepEqual(uploads.files.get(`${parent}/${fileName}`).data, source.data);
  source.attrs.mtime--;
  await close();

  await confirmDelete(deniedFile);
  await error(/접근을 거부/);
  assert.equal(uploads.files.get(`${parent}/${deniedFile}`).data.toString(), 'keep');
  await close();

  await confirmDelete(raceFolder);
  await error(/빈 폴더만 삭제/);
  assert.equal(uploads.files.get(`${parent}/${raceFolder}/.새 파일`).data.toString(), 'keep');
  await close();

  await confirmDelete(emptyFolder);
  await done(emptyFolder);
  await confirmDelete(fileName);
  await done(fileName);
  assert.equal(uploads.files.has(`${parent}/${fileName}`), false);
  assert.equal(uploads.deletions, 4);
}

async function verifyBatchDelete(page, command, profile, authentication, remote, uploads) {
  const parent = '/home/stackport/일괄 정리';
  const fullPath = name => `${parent}/${name}`;
  const write = name => uploads.files.set(fullPath(name), { data: Buffer.from('keep'), attrs: { ...file('').attrs, size: 4 } });
  const empty = '비어 있는 폴더';
  const occupied = '숨김이 있는 폴더';
  const changed = '변경한 파일.bin';
  const saved = '보존 확인.bin';
  const first = '첫 번째 삭제.bin';
  const denied = '삭제 금지.bin';
  const unknown = '삭제 응답만.bin';
  const direct = '승인 재사용 검증.bin';
  const normal = '지울 파일.bin';
  for (const folder of [parent, fullPath(empty), fullPath(occupied)]) uploads.comparisonDirectories.set(folder, []);
  for (const name of [changed, saved, first, denied, unknown, direct, normal, `${occupied}/.숨김`]) write(name);
  await remote.getByLabel('원격 파일 경로').fill(parent);
  await remote.getByRole('button', { name: '이동', exact: true }).click();
  await remote.getByText(normal, { exact: true }).waitFor();

  const selecting = remote.getByRole('button', { name: '삭제 항목 선택', exact: true });
  const dialog = page.getByRole('alertdialog', { name: '원격 항목 일괄 삭제', exact: true });
  const apply = dialog.getByRole('button', { name: '영구 삭제', exact: true });
  const approval = dialog.getByLabel('운영 환경 삭제 확인', { exact: true });
  const row = name => dialog.getByRole('listitem').filter({ has: page.getByText(fullPath(name), { exact: true }) });
  const select = name => remote.getByRole('checkbox', { name: `${name} 삭제 선택`, exact: true });
  const review = count => remote.getByRole('button', { name: `삭제 검토 ${count}개`, exact: true });
  const cancel = dialog.getByRole('button', { name: '취소', exact: true });
  const closeResult = async () => {
    await dialog.getByRole('button', { name: '결과 닫기', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await remote.getByRole('button', { name: '삭제 항목 선택', exact: true, pressed: false }).waitFor();
  };
  async function openReview(names) {
    await selecting.click();
    for (const name of names) await select(name).check();
    await review(names.length).click();
    await dialog.getByText(fullPath(names[0]), { exact: true }).waitFor();
  }
  async function approve() {
    await approval.fill('PROD');
    await apply.click();
    await dialog.getByRole('list', { name: '일괄 삭제 결과', exact: true }).waitFor();
  }

  await openReview([normal, occupied]);
  await row(occupied).getByText(/빈 폴더만 삭제/).waitFor();
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await cancel.evaluate(button => button === document.activeElement), true);
  await cancel.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await select(normal).isChecked(), true);
  assert.equal(await review(2).evaluate(button => button === document.activeElement), true);
  assert.equal(uploads.deletions, 0);
  assert.equal(uploads.files.get(fullPath(`${occupied}/.숨김`)).data.toString(), 'keep');
  await selecting.click();

  await openReview([saved, changed]);
  await approval.fill('prod');
  assert.equal(await apply.isDisabled(), true);
  uploads.files.get(fullPath(changed)).attrs.mtime++;
  await approve();
  await row(saved).getByText('실행 안 함', { exact: true }).waitFor();
  await row(changed).getByText(/삭제 확인 이후 원격 항목이 변경/).waitFor();
  assert.equal(uploads.deletions, 0);
  assert.equal(uploads.files.has(fullPath(changed)), true);
  await closeResult();

  await openReview([saved, empty]);
  const added = `${empty}/.검토 후 생긴 파일`;
  write(added);
  await approve();
  await row(saved).getByText('실행 안 함', { exact: true }).waitFor();
  await row(empty).getByText(/빈 폴더만 삭제/).waitFor();
  assert.equal(uploads.deletions, 0);
  assert.equal(uploads.files.has(fullPath(added)), true);
  assert.equal(uploads.files.has(fullPath(saved)), true);
  await closeResult();
  uploads.files.delete(fullPath(added));

  await openReview([normal, empty]);
  await row(empty).getByText('빈 폴더', { exact: true }).waitFor();
  assert.equal(await apply.isDisabled(), true);
  if (process.env.STACKPORT_TEST_SCREENSHOT) await dialog.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 360, deviceScaleFactor: 1, mobile: false });
    await page.waitForFunction(() => innerWidth === 400 && innerHeight === 360);
    const frame = await dialog.boundingBox();
    const button = await apply.boundingBox();
    assert.ok(frame && button && button.y + button.height <= frame.y + frame.height && button.y + button.height < 360,
      `The approval button stays visible in a short window. ${JSON.stringify({ frame, button })}`);
    assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'The dialog fits a narrow window.');
  } finally {
    await client.send('Emulation.clearDeviceMetricsOverride');
    await client.detach();
  }
  await approve();
  for (const name of [normal, empty]) await row(name).getByText('삭제 확인', { exact: true }).waitFor();
  assert.equal(uploads.files.has(fullPath(normal)), false);
  assert.equal(uploads.comparisonDirectories.has(fullPath(empty)), false);
  assert.equal(uploads.deletions, 2);
  await closeResult();

  await openReview([first, denied, saved]);
  await approve();
  await row(first).getByText('삭제 확인', { exact: true }).waitFor();
  await row(denied).getByText(/접근을 거부/).waitFor();
  await row(saved).getByText('실행 안 함', { exact: true }).waitFor();
  assert.equal(uploads.files.has(fullPath(first)), false);
  assert.equal(uploads.files.has(fullPath(saved)), true);
  assert.equal(uploads.deletions, 4);
  await closeResult();

  await openReview([unknown, saved]);
  await approve();
  await row(unknown).getByText('결과 미확인', { exact: true }).waitFor();
  await row(saved).getByText('실행 안 함', { exact: true }).waitFor();
  assert.equal(uploads.files.has(fullPath(unknown)), true);
  assert.equal(uploads.deletions, 5);
  await closeResult();

  const connect = () => command('open_sftp', { profile, confirmation: 'PROD', authentication });
  const session = await connect();
  const otherSession = await connect();
  const id = session.id;
  try {
    const listing = await command('list_sftp_directory', { id, path: { kind: 'text', value: parent } });
    const { location, size, modified, kind } = listing.entries.find(entry => entry.name === direct);
    const source = { location, size, modified, kind };
    const preview = (sources = [source], folder = listing.location) => command('preview_sftp_batch_delete', { id, parent: folder, sources });
    const run = (token, confirmation = 'PROD', connection = id) => command('delete_sftp_batch', { id: connection, token, confirmation });
    await assert.rejects(preview([source, source]), /중복된 경로/);
    await assert.rejects(preview([source], listing.parent), /현재 원격 폴더/);
    await assert.rejects(preview(Array(65).fill(source)), /64개/);
    const discarded = await preview();
    await command('discard_sftp_delete', { id, token: discarded.token });
    await assert.rejects(run(discarded.token), /만료되었거나/);
    const { token } = await preview();
    await assert.rejects(run(token, ''), /PROD/);
    await assert.rejects(run(token, 'PROD', otherSession.id), /만료되었거나/);
    await assert.rejects(command('delete_sftp_entry', { id, token, confirmation: 'PROD' }), /만료되었거나/);
    assert.equal(uploads.files.has(fullPath(direct)), true);
    const result = await run(token);
    assert.deepEqual(result.items, [{ path: fullPath(direct), status: 'deleted' }]);
    await assert.rejects(run(token), /이미 사용/);
    assert.equal(uploads.files.has(fullPath(direct)), false);
    const audit = await command('list_audit_events', { before: null });
    const batchEvents = audit.events.filter(event => event.operation === 'sftp.delete.batch' && event.profile_id === profile.id);
    assert.ok(batchEvents.some(event => event.environment === 'PROD' && event.outcome === 'succeeded' && event.affected_count === 2));
    assert.ok(batchEvents.some(event => event.environment === 'PROD' && event.outcome === 'failed' && event.affected_count === 1));
    assert.ok(batchEvents.some(event => event.outcome === 'failed' && event.affected_count === 0));
    assert.doesNotMatch(JSON.stringify(batchEvents), /일괄 정리|보존 확인/);
  } finally {
    await command('close_sftp', { id: otherSession.id });
    await command('close_sftp', { id });
  }
}

async function verifyDeleteToken(command, profile, authentication, uploads) {
  const name = '빈 복사본.txt';
  const path = '/home/stackport/정리';
  const session = await command('open_sftp', { profile, confirmation: 'PROD', authentication });
  const id = session.id;
  try {
    const folder = await command('list_sftp_directory', { id, path: { kind: 'text', value: path } });
    const prepare = (itemName = name) => {
      const { location, kind, size, modified } = folder.entries.find(entry => entry.name === itemName);
      return command('preview_sftp_delete', { id, parent: folder.location, source: { location, kind, size, modified } });
    };
    const apply = (token, confirmation = 'PROD') => command('delete_sftp_entry', { id, token, confirmation });
    await assert.rejects(apply('missing-token'), /만료되었거나/);
    const discarded = await prepare();
    await command('discard_sftp_delete', { id, token: discarded.token });
    await assert.rejects(apply(discarded.token), /만료되었거나/);
    const preview = await prepare();
    assert.equal(preview.path, `${path}/${name}`);
    await assert.rejects(apply(preview.token, ''), /PROD/);
    assert.equal(uploads.files.has(preview.path), true);
    await apply(preview.token);
    assert.equal(uploads.files.has(preview.path), false);
    await assert.rejects(apply(preview.token), /이미 사용/);
    const beforeChange = await prepare('빈 원격 파일.txt');
    const { host, port, username, environment } = profile;
    const updated = await command('update_ssh_profile', {
      id: profile.id,
      revision: profile.revision,
      input: { name: '설정이 변경된 운영 서버', host, port, username, environment },
    });
    await assert.rejects(apply(beforeChange.token), /연결 설정이 변경/);
    assert.equal(uploads.files.has(beforeChange.path), true);
    return updated;
  } finally {
    await command('close_sftp', { id });
  }
}

async function verifyEditor(page, remote, uploads, local) {
  const folder = '/home/stackport/정리';
  const fileName = '편집 원본.txt';
  const filePath = `${folder}/${fileName}`;
  const original = Buffer.from('\uFEFFalpha\r\nstart\r\n');
  const saved = Buffer.from('\uFEFFalpha\r\nsaved\r\n');
  const external = Buffer.from('\uFEFFalpha\r\nother\r\n');
  const draft = 'alpha\n편집 내용 유지\n';
  const dialog = page.getByRole('dialog', { name: '원격 텍스트 편집' });
  const text = dialog.getByLabel('파일 내용');
  const confirmation = dialog.getByLabel('운영 환경 저장 확인');
  const save = dialog.getByRole('button', { name: '저장', exact: true });
  const sourceMetadata = { ...file('').attrs, size: original.length, uid: 1001, gid: 1002, mode: 0o100640 };
  uploads.files.set(filePath, { data: original, attrs: sourceMetadata });
  uploads.files.set(`${folder}/편집 불가.bin`, { data: Buffer.from([0, 255]), attrs: { ...file('').attrs, size: 2 } });
  const tooBig = Buffer.alloc(512 * 1024 + 1, 65);
  uploads.files.set(`${folder}/편집 큰 파일.txt`, { data: tooBig, attrs: { ...file('').attrs, size: tooBig.length } });
  const highlighted = new Map([['편집 설정.JSON', '{"경로":"한글", "enabled":true}'], ['편집 문서.xml', '<보고서 id="1">내용</보고서>']]);
  for (const [name, value] of highlighted) {
    const data = Buffer.from(value);
    uploads.files.set(`${folder}/${name}`, { data, attrs: { ...file('').attrs, size: data.length } });
  }
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  const open = name => remote.getByRole('button', { name: `${name} 편집`, exact: true }).click();
  const error = pattern => dialog.getByRole('alert').getByText(pattern).waitFor();
  const done = async () => {
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('status').getByText('원격 파일 저장 완료', { exact: true }).waitFor();
  };
  const noPartials = () => assert.ok(Array.from(uploads.files.keys()).every(name => !path.posix.basename(name).startsWith('.stackport-upload-')));

  for (const [name, message] of [['편집 불가.bin', /UTF-8 텍스트/], ['편집 큰 파일.txt', /512 KiB/]]) {
    await open(name);
    await error(message);
    await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
    await dialog.waitFor({ state: 'detached' });
  }
  const syntax = dialog.locator('.code-highlight-lines');
  for (const [name, value] of highlighted) {
    await open(name);
    const token = name.endsWith('.JSON') ? ['property', '"경로"'] : ['tag', '<보고서 id="1">'];
    await syntax.locator(`[data-syntax="${token[0]}"]`).getByText(token[1], { exact: true }).waitFor();
    assert.equal(await text.inputValue(), value);
    assert.equal(await syntax.textContent(), value);
    assert.equal(await syntax.locator('보고서').count(), 0);
    await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
    await dialog.waitFor({ state: 'detached' });
    uploads.files.delete(`${folder}/${name}`);
  }

  await open(fileName);
  await text.waitFor();
  assert.equal(await syntax.count(), 0);
  assert.equal(await text.inputValue(), 'alpha\nstart\n');
  await dialog.getByText(/UTF-8 BOM · CRLF/).waitFor();
  await text.press('Control+Home');
  await text.press('Shift+End');
  await text.press('Control+f');
  const search = dialog.getByRole('searchbox', { name: '찾을 텍스트', exact: true });
  assert.equal(await search.inputValue(), 'alpha');
  await search.press('Enter');
  await dialog.getByText('1 / 1', { exact: true }).waitFor();
  assert.equal(await text.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd)), 'alpha');
  await text.press('Control+h');
  const replace = dialog.getByRole('group', { name: '편집기 바꾸기', exact: true });
  await replace.getByRole('textbox', { name: '바꿀 내용', exact: true }).fill('edited-alpha');
  await replace.getByRole('button', { name: '한 건 바꾸기', exact: true }).click();
  await replace.getByRole('status').getByText('1개 위치를 바꿨습니다.', { exact: true }).waitFor();
  assert.equal(await text.inputValue(), 'edited-alpha\nstart\n');
  assert.deepEqual(uploads.files.get(filePath).data, original);
  await text.press('Control+z');
  assert.equal(await text.inputValue(), 'alpha\nstart\n');
  await text.press('Escape');
  await search.waitFor({ state: 'detached' });
  assert.equal(await text.inputValue(), 'alpha\nstart\n');
  const multiline = [...Array.from({ length: 199 }, () => 'fixture line'), '한😀'].join('\n');
  await text.fill(multiline);
  await text.press('Control+End');
  await dialog.getByText('200줄 · 3열', { exact: true }).waitFor();
  await dialog.locator('.code-gutter-lines > [data-active="true"]').getByText('200', { exact: true }).waitFor();
  assert.ok(await dialog.locator('.code-gutter-lines > div').count() < 30);
  await text.fill('alpha\neditor input\n');
  await verifyExternalEditor(dialog, text, save, () => assert.deepEqual(uploads.files.get(filePath).data, original));
  assert.equal(await text.inputValue(), 'alpha\nsaved\n');
  await confirmation.fill('prod');
  assert.equal(await save.isDisabled(), true);
  await confirmation.fill('PROD');
  await text.press('Control+s');
  await done();
  assert.equal(uploads.edits, 1);
  assert.deepEqual(uploads.files.get(filePath).data, saved);
  const attrs = uploads.files.get(filePath).attrs;
  assert.equal(attrs.mode, sourceMetadata.mode);
  assert.equal(attrs.uid, sourceMetadata.uid);
  assert.equal(attrs.gid, sourceMetadata.gid);
  await page.getByText('SHA-256', { exact: true }).click();
  await page.getByText(createHash('sha256').update(saved).digest('hex'), { exact: true }).waitFor();
  noPartials();

  await open(fileName);
  await text.waitFor();
  assert.equal(await text.inputValue(), 'alpha\nsaved\n');
  await text.fill(draft);
  await confirmation.fill('PROD');
  const version = uploads.files.get(filePath);
  assert.equal(saved.length, external.length);
  version.data = external;
  await save.click();
  await error(/원격 파일이 변경/);
  assert.equal(await text.inputValue(), draft);
  assert.equal(uploads.edits, 1);
  assert.deepEqual(uploads.files.get(filePath).data, external);

  version.data = saved;
  uploads.editRace = () => { version.data = external; };
  const windowPid = process.env.STACKPORT_TEST_WINDOW_PID;
  let releaseWrite;
  if (windowPid) uploads.holdWrite = respond => { releaseWrite = respond; };
  await save.click();
  if (windowPid) {
    for (let retries = 0; retries < 50 && !releaseWrite; retries++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(releaseWrite, 'The synthetic server did not pause the edit write.');
    try {
      requestNativeClose(windowPid);
      await dialog.getByRole('status').getByText('원격 파일 저장을 끝내거나 중단한 뒤 앱을 닫을 수 있습니다.').waitFor();
      assert.equal(page.isClosed(), false);
    } finally {
      releaseWrite();
    }
  }
  await error(/원격 파일이 변경/);
  assert.equal(uploads.editRace, null);
  assert.equal(uploads.edits, 1);
  assert.deepEqual(uploads.files.get(filePath).data, external);
  noPartials();

  if (windowPid) {
    requestNativeClose(windowPid);
    await dialog.getByRole('status').getByText(/앱을 닫기 전에 처리 방법/).waitFor();
    await dialog.getByRole('button', { name: '변경 버리고 앱 종료', exact: true }).waitFor();
    await dialog.getByRole('button', { name: '계속 편집', exact: true }).click();
    assert.equal(page.isClosed(), false);
    assert.equal(await text.inputValue(), draft);
  }

  await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  await text.press('Control+h');
  await search.waitFor();
  assert.equal(await dialog.getByRole('button', { name: '바꾸기 옵션', exact: true }).count(), 0);
  await search.press('Escape');
  await dialog.getByRole('button', { name: '계속 편집', exact: true }).click();
  assert.equal(await text.inputValue(), draft);

  const chooseDraft = dialog.getByRole('button', { name: '로컬에 초안 저장', exact: true });
  const draftPath = dialog.getByLabel('새 로컬 초안 파일 경로');
  const localFile = path.join(local, '복구 초안.txt');
  const occupied = path.join(local, '기존 초안.txt');
  fs.writeFileSync(occupied, 'keep this file');
  await chooseDraft.click();
  await draftPath.fill(occupied);
  await dialog.getByRole('button', { name: '초안 저장', exact: true }).click();
  await error(/같은 이름의 파일/);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'keep this file');
  assert.equal(await text.inputValue(), draft);
  await draftPath.fill(localFile);
  await dialog.getByRole('button', { name: '초안 저장', exact: true }).click();
  await dialog.getByRole('status').getByText(/로컬 초안 저장 완료/).waitFor();
  const expected = Buffer.from('\uFEFF' + draft.replace(/\n/g, '\r\n'));
  assert.deepEqual(fs.readFileSync(localFile), expected);
  assert.equal(await text.inputValue(), draft);
  assert.equal(uploads.edits, 1);
  assert.deepEqual(uploads.files.get(filePath).data, external);

  await dialog.getByLabel('저장 위치').selectOption('copy');
  await dialog.getByLabel('새 파일 이름').fill('편집 보존본.txt');
  await dialog.getByRole('button', { name: '새 이름으로 저장', exact: true }).click();
  await done();
  assert.deepEqual(uploads.files.get(filePath).data, external);
  assert.deepEqual(uploads.files.get(`${folder}/편집 보존본.txt`).data, expected);
  noPartials();

  await open(fileName);
  await text.fill(draft);
  const exit = process.env.STACKPORT_TEST_DRAFT_EXIT === '1';
  if (exit) {
    assert.ok(windowPid, 'Native draft exit requires STACKPORT_TEST_WINDOW_PID.');
    requestNativeClose(windowPid);
    await dialog.getByRole('status').getByText(/앱을 닫기 전에 처리 방법/).waitFor();
  } else {
    await text.press('Escape');
    await dialog.getByRole('status').getByText(/편집기를 닫기 전에 처리 방법/).waitFor();
  }
  await chooseDraft.click();
  const destination = path.join(local, '닫기 전 초안.txt');
  await draftPath.fill(destination);
  const closed = exit ? page.waitForEvent('close') : dialog.waitFor({ state: 'detached' });
  await dialog.getByRole('button', { name: exit ? '초안 저장 후 앱 종료' : '초안 저장 후 닫기', exact: true }).click();
  await closed;
  if (!exit) await page.getByRole('status').getByText('로컬 초안 저장 완료', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(destination), expected);
  assert.deepEqual(uploads.files.get(filePath).data, external);
  return exit;
}

async function verifyExternalEditor(dialog, text, save, assertRemoteUnchanged) {
  const windowPid = process.env.STACKPORT_TEST_WINDOW_PID;
  const fixture = path.join(root, 'fixture editor.exe');
  execFileSync('rustc', [path.join(__dirname, 'fixtures', 'sftp_external_editor.rs'), '-o', fixture]);
  const trace = path.join(root, 'fixture editor.trace');
  const toggle = dialog.getByRole('button', { name: '외부 편집기', exact: true });
  const pathInput = dialog.getByLabel('편집기 실행 파일');
  const open = dialog.getByRole('button', { name: '외부 편집기에서 열기', exact: true });
  const detected = dialog.getByRole('status').getByText('외부 편집기에서 저장한 변경을 감지했습니다.');
  const importDraft = dialog.getByRole('button', { name: '변경 가져오기', exact: true });

  await toggle.click();
  await pathInput.fill('missing.exe');
  await open.click();
  await dialog.getByRole('alert').getByText(/\.exe 파일 경로/).waitFor();
  assert.equal(await text.isEditable(), true);

  await pathInput.fill(fixture);
  await open.click();
  await detected.waitFor();
  const discarded = fs.readFileSync(trace, 'utf8');
  assert.ok(fs.existsSync(discarded));
  assert.equal(await text.isEditable(), false);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '닫기', exact: true }).last().isDisabled(), true);
  if (windowPid) {
    requestNativeClose(windowPid);
    await dialog.getByRole('status').getByText(/외부 편집을 마치거나 취소한 뒤 앱을 닫을/).waitFor();
  }
  await dialog.getByRole('button', { name: '외부 편집 취소', exact: true }).click();
  await dialog.getByRole('button', { name: '계속 감시', exact: true }).click();
  await importDraft.waitFor();
  assertRemoteUnchanged();
  await dialog.getByRole('button', { name: '외부 편집 취소', exact: true }).click();
  await dialog.getByRole('button', { name: '임시 파일 삭제', exact: true }).click();
  await toggle.waitFor();
  assert.equal(fs.existsSync(discarded), false);
  assert.equal(await text.inputValue(), 'alpha\neditor input\n');

  await toggle.click();
  assert.equal(await pathInput.inputValue(), fixture);
  await open.click();
  await detected.waitFor();
  const imported = fs.readFileSync(trace, 'utf8');
  assert.notEqual(imported, discarded);
  assertRemoteUnchanged();
  await importDraft.click();
  await toggle.waitFor();
  assert.equal(fs.existsSync(imported), false);
  assert.equal(await text.isEditable(), true);
  assertRemoteUnchanged();
}

async function verifyEditorCopyOnly(page, remote, uploads) {
  await remote.getByRole('button', { name: '대시보드.txt 편집', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '원격 텍스트 편집' });
  await dialog.getByText(/같은 폴더에 새 이름으로 저장/).waitFor();
  assert.equal(await dialog.getByLabel('저장 위치').count(), 0);
  await dialog.getByLabel('파일 내용').fill('편집 복사본');
  await dialog.getByLabel('새 파일 이름').fill('확장 없는 서버의 복사본.txt');
  await dialog.getByRole('button', { name: '새 이름으로 저장', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await remote.getByText('확장 없는 서버의 복사본.txt', { exact: true }).waitFor();
  assert.equal(uploads.files.get('/home/stackport/확장 없는 서버의 복사본.txt').data.toString(), '편집 복사본');
  assert.equal(uploads.edits, 1);
}

async function verifyFileAudit(page, command, project, profile, localPath) {
  const fileEvents = [];
  let before = null;
  do {
    const { events, next_cursor } = await command('list_audit_events', { before });
    fileEvents.push(...events.filter(event => event.operation.startsWith('sftp.')));
    before = next_cursor;
  } while (before !== null);
  const groups = Map.groupBy(fileEvents, event => event.correlation_id);
  for (const records of groups.values()) {
    assert.equal(records.length, 2);
    const [end, start] = records;
    assert.notEqual(start.id, end.id);
    assert.equal(start.outcome, 'started');
    assert.ok(end.operation === start.operation || end.operation === `${start.operation}.cancel`);
  }
  for (const operation of ['sftp.download', 'sftp.upload', 'sftp.copy']) {
    for (const outcome of ['started', 'succeeded', 'failed']) {
      assert.ok(fileEvents.some(event => event.operation === operation && event.outcome === outcome));
    }
    assert.ok(fileEvents.some(event => event.operation === `${operation}.cancel` && event.outcome === 'succeeded'));
  }
  for (const operation of ['sftp.mkdir', 'sftp.rename', 'sftp.move', 'sftp.delete', 'sftp.chmod', 'sftp.chown']) {
    for (const outcome of ['started', 'succeeded', 'failed']) {
      assert.ok(fileEvents.some(event => event.operation === operation && event.outcome === outcome));
    }
  }
  for (const event of fileEvents) {
    assert.equal(event.project_id, project.id);
    assert.equal(event.profile_id, profile.id);
    assert.equal(event.environment, 'PROD');
    if (event.operation === 'sftp.delete') assert.equal(event.policy, 'sftp-delete-preview-prod-required');
    if (event.operation === 'sftp.chmod' || event.operation === 'sftp.chown') assert.equal(event.policy, 'sftp-pinned-host-attributes-verified');
    assert.equal(event.actor, 'local');
    assert.equal(event.object_name, null);
    if (event.operation.startsWith('sftp.sync')) {
      assert.equal(event.policy, event.operation.startsWith('sftp.sync.delete') ? 'sftp-pinned-host-sync-mirror-delete-confirmed' : 'sftp-pinned-host-sync-verified-plan');
      if (event.outcome === 'started') assert.equal(event.affected_count, null);
    } else {
      assert.equal(event.affected_count, event.outcome === 'succeeded' && !event.operation.endsWith('.cancel') ? 1 : null);
    }
    assert.ok(Number.isFinite(Date.parse(event.occurred_at)));
  }
  assert.deepEqual(fileEvents.filter(event => event.operation === 'sftp.sync' && event.outcome === 'failed')
    .map(event => event.affected_count).sort(), [1, 1, 4]);
  assert.deepEqual(fileEvents.filter(event => event.operation === 'sftp.sync.delete' && event.outcome === 'failed')
    .map(event => event.affected_count).sort(), [3, 3]);
  assert.deepEqual(fileEvents.filter(event => event.operation === 'sftp.sync.delete.cancel' && event.outcome === 'succeeded')
    .map(event => event.affected_count), [1]);
  const serialized = JSON.stringify(fileEvents);
  for (const privateValue of [localPath, '/home/stackport', '새 원격 파일.bin', '새 테스트 폴더', '변경한 파일.bin', '변경한 폴더', '전송.bin', '동일 폴더 복사.bin', '비어 있는 폴더', '빈 복사본.txt', '편집 원본.txt', '편집 내용 유지', password, passphrase]) {
    assert.equal(serialized.includes(privateValue), false);
  }
  await page.getByRole('button', { name: '작업 기록', exact: true }).click();
  await page.getByRole('heading', { name: '작업 기록', exact: true }).waitFor();
  const expected = [];
  for (const action of ['SFTP 다운로드', 'SFTP 업로드', 'SFTP 복사']) {
    for (const state of ['시작', '완료', '실패', '중단']) {
      expected.push({ action, state });
    }
  }
  for (const action of ['SFTP 폴더 생성', 'SFTP 이름 변경', 'SFTP 이동', 'SFTP 삭제', 'SFTP 편집 저장', 'SFTP 권한 변경', 'SFTP 소유자·그룹 변경']) {
    expected.push({ action, state: '완료' }, { action, state: '실패' });
  }
  expected.push({ action: 'SFTP 폴더 동기화', state: '시작' }, { action: 'SFTP 폴더 동기화', state: '실패' });
  for (const state of ['시작', '실패', '중단']) expected.push({ action: 'SFTP 폴더 동기화 · 삭제 포함', state });
  const history = page.locator('.audit-card .audit-list');
  const older = page.getByRole('button', { name: '이전 기록 더 보기', exact: true });
  await history.waitFor();
  while (expected.length) {
    for (let i = expected.length - 1; i >= 0; i--) {
      const { action, state } = expected[i];
      const rows = history.getByRole('listitem').filter({ hasText: action });
      if (await rows.getByText(state, { exact: true }).count()) expected.splice(i, 1);
    }
    if (!expected.length || !await older.isEnabled()) break;
    const first = await history.locator('dd').first().textContent();
    await older.click();
    await page.waitForFunction(id => {
      const current = document.querySelector('.audit-card .audit-list dd');
      return current && current.textContent !== id;
    }, first);
  }
  assert.deepEqual(expected, []);
  assert.ok(fileEvents.some(event => event.operation === 'sftp.edit' && event.outcome === 'failed'));
  assert.ok(fileEvents.some(event => event.operation === 'sftp.edit' && event.outcome === 'succeeded'));
  assert.ok(fileEvents.some(event => event.operation === 'sftp.edit.copy' && event.outcome === 'succeeded'));
}

async function verifyFolderComparison(page, local, uploads) {
  const rootPath = '/home/stackport';
  const time = 1700000000;
  const remoteFixtures = [];
  function localFile(name, data) {
    const destination = path.join(local, name);
    fs.writeFileSync(destination, data);
    fs.utimesSync(destination, time, time);
  }
  function remoteEntry(name, entry) {
    const destination = `${rootPath}/${name}`;
    remoteFixtures.push(destination);
    uploads.files.set(destination, entry);
  }
  function remoteFile(name, data, modified = time) {
    const bytes = Buffer.from(data);
    remoteEntry(name, { data: bytes, attrs: { ...file('').attrs, size: bytes.length, mtime: modified } });
  }
  localFile('비교 일치.txt', 'abcd');
  remoteFile('비교 일치.txt', 'wxyz');
  localFile('비교 차이.txt', 'a');
  remoteFile('비교 차이.txt', 'long', time + 1);
  localFile('줄 비교.txt', '\uFEFF머리\r\n원래 줄\r\n그대로\r\n마지막');
  remoteFile('줄 비교.txt', '머리\n추가 줄\n다음 줄\n그대로\r\n마지막');
  const originalMergeLocal = '\uFEFF시작\r\n로컬 첫째\r\n공통\r\n로컬 둘째\r\n끝';
  const originalMergeRemote = '시작\r\n원격 첫째\n공통\r\n원격 둘째\n끝';
  localFile('병합 원본.conf', originalMergeLocal);
  remoteFile('병합 원본.conf', originalMergeRemote);
  const originalBinary = Buffer.alloc(18, 0);
  const changedBinary = Buffer.concat([originalBinary, Buffer.from([0xfe])]);
  changedBinary[17] = 0xff;
  localFile('바이트 비교.bin', originalBinary);
  remoteFile('바이트 비교.bin', changedBinary);
  localFile('큰 비교.bin', Buffer.alloc(65537, 0));
  remoteFile('큰 비교.bin', Buffer.alloc(65537, 0xff));
  localFile('속성 확인.txt', 'test');
  remoteEntry('속성 확인.txt', { data: Buffer.from('test'), attrs: { mode: 0o100640 } });
  localFile('정리', 'directory mismatch');
  fs.mkdirSync(path.join(local, '문서'));
  localFile('Case.txt', 'local case');
  remoteFile('case.txt', 'remote case');

  const compare = page.getByRole('dialog', { name: '폴더 비교', exact: true });
  const table = compare.getByRole('table', { name: '폴더 비교 결과', exact: true });
  const row = name => table.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  const filter = compare.getByLabel('비교 결과 필터');
  const refresh = compare.getByRole('button', { name: '다시 비교', exact: true });
  const before = { edits: uploads.edits, moves: uploads.moves, deletions: uploads.deletions };
  await page.getByRole('button', { name: '폴더 비교', exact: true }).click();
  await compare.getByText(local, { exact: true }).waitFor();
  await compare.getByText(rootPath, { exact: true }).waitFor();
  await row('비교 차이.txt').getByText('크기 다름 · 원격 수정 시각이 더 최근', { exact: true }).waitFor();
  await row('속성 확인.txt').getByText('크기 또는 수정 시각 미확인', { exact: true }).waitFor();
  await row('정리').getByText('유형 다름', { exact: true }).waitFor();
  assert.equal(await row('비교 일치.txt').count(), 0);
  await filter.selectOption('all');
  await row('비교 일치.txt').getByText('크기·수정 시각 일치', { exact: true }).waitFor();
  await row('문서').getByText('양쪽 폴더', { exact: true }).waitFor();
  const compared = row('비교 일치.txt');
  const hash = compared.getByRole('button', { name: '비교 일치.txt 내용 비교', exact: true });
  await hash.click();
  await compared.getByText('내용 다름', { exact: true }).waitFor();
  await compared.getByText('SHA-256', { exact: true }).click();
  await compared.getByText(createHash('sha256').update('abcd').digest('hex'), { exact: true }).waitFor();
  await compared.getByText(createHash('sha256').update('wxyz').digest('hex'), { exact: true }).waitFor();
  await filter.selectOption('issues');
  await compared.getByText('내용 다름', { exact: true }).waitFor();

  const difference = page.getByRole('dialog', { name: '파일 차이', exact: true });
  async function openDifference(name) {
    const item = row(name);
    await item.getByRole('button', { name: `${name} 내용 비교`, exact: true }).click();
    await item.getByRole('button', { name: `${name} 차이 보기`, exact: true }).click();
    await difference.getByText(name, { exact: true }).waitFor();
  }
  await openDifference('줄 비교.txt');
  const text = difference.getByRole('table', { name: '텍스트 줄 비교', exact: true });
  await difference.getByText('UTF-8 · 2줄 삭제 · 3줄 추가', { exact: true }).waitFor();
  await text.getByText('BOM', { exact: true }).waitFor();
  await text.getByText('CRLF', { exact: true }).first().waitFor();
  const retained = text.getByRole('row').filter({ hasText: '그대로' });
  assert.deepEqual(await retained.getByRole('cell').allTextContents(), ['3', '4', '그대로']);
  await difference.getByRole('checkbox', { name: '공백 표시', exact: true }).check();
  await text.getByText('추가·줄', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await difference.waitFor({ state: 'hidden' });
  await compare.waitFor();

  await openDifference('병합 원본.conf');
  const mergeButton = difference.getByRole('button', { name: '텍스트 병합', exact: true });
  await mergeButton.click();
  const merge = page.getByRole('dialog', { name: '텍스트 병합', exact: true });
  await merge.getByText('1 / 2개 변경 구간', { exact: true }).waitFor();
  const localSide = merge.getByRole('radio', { name: '로컬 사용', exact: true });
  const remoteSide = merge.getByRole('radio', { name: '원격 사용', exact: true });
  assert.equal(await localSide.isChecked(), true);
  await remoteSide.check();
  await merge.getByRole('button', { name: '다음 구간', exact: true }).click();
  await merge.getByText('2 / 2개 변경 구간', { exact: true }).waitFor();
  await merge.getByRole('heading', { name: '로컬 · 4행부터 1줄', exact: true }).waitFor();
  assert.equal(await localSide.isChecked(), true);
  await merge.getByRole('button', { name: '이전 구간', exact: true }).click();
  assert.equal(await remoteSide.isChecked(), true);
  const output = '\uFEFF시작\r\n원격 첫째\n공통\r\n로컬 둘째\r\n끝';
  await merge.getByText(/병합 결과 미리보기/).click();
  const preview = merge.locator('pre[aria-label="병합 결과"]');
  assert.equal(await preview.textContent(), output);
  const bom = merge.getByRole('checkbox', { name: 'UTF-8 BOM 포함', exact: true });
  await bom.uncheck();
  assert.equal(await preview.textContent(), output.slice(1));
  await bom.check();
  const mergedFileInput = merge.getByRole('textbox', { name: '새 파일의 절대 경로', exact: true });
  const saveMerged = merge.getByRole('button', { name: '새 파일로 저장', exact: true });
  const sourceFile = path.join(local, '병합 원본.conf');
  await mergedFileInput.fill(sourceFile);
  await saveMerged.click();
  await merge.getByRole('alert').getByText(/같은 이름의 파일/).waitFor();
  assert.deepEqual(fs.readFileSync(sourceFile), Buffer.from(originalMergeLocal));
  const resultFile = path.join(local, '병합 결과.conf');
  await mergedFileInput.fill(resultFile);
  await saveMerged.click();
  await merge.getByText(/저장했습니다/).waitFor();
  assert.deepEqual(fs.readFileSync(resultFile), Buffer.from(output));
  assert.deepEqual(fs.readFileSync(sourceFile), Buffer.from(originalMergeLocal));
  assert.deepEqual(uploads.files.get(`${rootPath}/병합 원본.conf`).data, Buffer.from(originalMergeRemote));
  assert.equal(fs.readdirSync(local).some(file => file.startsWith('.stackport-merge-')), false);
  await page.keyboard.press('Escape');
  await merge.waitFor({ state: 'hidden' });
  await difference.waitFor();
  assert.equal(await mergeButton.evaluate(button => button === document.activeElement), true);
  await difference.getByRole('button', { name: '닫기', exact: true }).click();
  await compare.waitFor();

  await openDifference('바이트 비교.bin');
  await difference.getByText('바이너리 · 같은 오프셋에서 2바이트 차이', { exact: true }).waitFor();
  assert.equal(await mergeButton.count(), 0);
  const bytes = difference.getByRole('table', { name: '바이너리 바이트 비교', exact: true });
  const byteRow = bytes.getByRole('row').filter({ hasText: '00000010' });
  assert.deepEqual(await byteRow.locator('mark').allTextContents(), ['00', '──', 'FF', 'FE']);
  await difference.getByRole('button', { name: '닫기', exact: true }).click();
  await difference.waitFor({ state: 'hidden' });
  await compare.waitFor();

  await filter.selectOption('all');
  const large = row('큰 비교.bin');
  await large.getByRole('button', { name: '큰 비교.bin 내용 비교', exact: true }).click();
  await large.getByText('내용 다름', { exact: true }).waitFor();
  await large.getByText(/차이 보기는 양쪽 파일 64 KiB 이하/).waitFor();
  assert.equal(await large.getByRole('button', { name: '큰 비교.bin 차이 보기', exact: true }).count(), 0);
  await filter.selectOption('issues');

  const changed = uploads.files.get(`${rootPath}/비교 일치.txt`);
  changed.data = Buffer.from('abcd');
  changed.attrs.mtime = time + 1;
  await hash.click();
  await compared.getByRole('alert').getByText(/목록을 읽은 뒤 파일이 변경/).waitFor();
  await refresh.click();
  await compared.getByText('원격 수정 시각이 더 최근', { exact: true }).waitFor();
  await hash.click();
  await compared.getByText('내용 일치', { exact: true }).waitFor();
  await filter.selectOption('local');
  await row('Case.txt').getByText('로컬에만 있음', { exact: true }).waitFor();
  assert.equal(await row('case.txt').count(), 0);
  await filter.selectOption('remote');
  await row('case.txt').getByText('원격에만 있음', { exact: true }).waitFor();
  assert.equal(await row('Case.txt').count(), 0);
  uploads.unavailableDirectories.add(rootPath);
  await refresh.click();
  await compare.getByRole('alert').getByText(/원격 폴더.*경로가 없거나/).waitFor();
  assert.equal(await table.count(), 0);
  uploads.unavailableDirectories.clear();
  remoteFile('다시 읽은 파일.txt', 'fresh');
  await refresh.click();
  await row('다시 읽은 파일.txt').getByText('원격에만 있음', { exact: true }).waitFor();
  await compare.getByRole('button', { name: '닫기', exact: true }).click();

  await page.getByRole('button', { name: '파일 비교', exact: true }).click();
  const pair = page.getByRole('dialog', { name: '파일 비교', exact: true });
  const leftFile = pair.getByRole('combobox', { name: '로컬 파일', exact: true });
  const rightFile = pair.getByRole('combobox', { name: '원격 파일', exact: true });
  const runPair = pair.getByRole('button', { name: '내용 비교', exact: true });
  const viewPair = pair.getByRole('button', { name: '차이 보기', exact: true });
  await leftFile.selectOption({ label: 'Case.txt' });
  assert.equal(await runPair.isEnabled(), false);
  assert.equal(await leftFile.locator('option', { hasText: /^문서$/ }).count(), 0);
  await rightFile.selectOption({ label: '다시 읽은 파일.txt' });
  await runPair.click();
  await pair.getByText('내용 다름', { exact: true }).waitFor();
  await pair.getByText('SHA-256', { exact: true }).click();
  await pair.getByText(createHash('sha256').update('local case').digest('hex'), { exact: true }).waitFor();
  await pair.getByText(createHash('sha256').update('fresh').digest('hex'), { exact: true }).waitFor();
  await viewPair.click();
  await difference.getByText('Case.txt ↔ 다시 읽은 파일.txt', { exact: true }).waitFor();
  const pairText = difference.getByRole('table', { name: '텍스트 줄 비교', exact: true });
  await pairText.getByText('local case', { exact: true }).waitFor();
  await pairText.getByText('fresh', { exact: true }).waitFor();
  await difference.getByRole('button', { name: '닫기', exact: true }).click();
  await rightFile.selectOption({ label: 'case.txt' });
  assert.equal(await viewPair.count(), 0);
  uploads.files.get(`${rootPath}/case.txt`).attrs.mtime++;
  await runPair.click();
  await pair.getByRole('alert').getByText(/목록을 읽은 뒤 파일이 변경/).waitFor();
  await pair.getByRole('button', { name: '목록 새로고침', exact: true }).click();
  await leftFile.selectOption({ label: 'Case.txt' });
  await rightFile.selectOption({ label: 'case.txt' });
  await runPair.click();
  await pair.getByText('내용 다름', { exact: true }).waitFor();
  await pair.getByRole('button', { name: '닫기', exact: true }).click();

  for (const child of ['깊이', '열수없음', '바뀐 경로']) {
    fs.mkdirSync(path.join(local, '문서', child));
    uploads.comparisonDirectories.set(`${rootPath}/문서/${child}`, []);
  }
  localFile('문서/깊이/설정.txt', 'left');
  remoteFile('문서/깊이/설정.txt', 'rght');
  localFile('문서/깊이/지역.txt', 'local child');
  remoteFile('문서/깊이/원격.txt', 'remote child');
  localFile('문서/열수없음/보류.txt', 'unknown child');
  remoteFile('정리/경로 표식.txt', 'outside alias path');
  uploads.unavailableDirectories.add(`${rootPath}/문서/열수없음`);
  uploads.aliases.set(`${rootPath}/문서/바뀐 경로`, `${rootPath}/정리`);

  await page.getByRole('button', { name: '폴더 비교', exact: true }).click();
  const includeChildren = compare.getByRole('checkbox', { name: '하위 폴더 포함', exact: true });
  await row('Case.txt').waitFor();
  assert.equal(await row('문서/깊이/원격.txt').count(), 0);
  await includeChildren.check();
  await table.getByRole('columnheader', { name: '상대 경로', exact: true }).waitFor();
  await row('문서/깊이/지역.txt').getByText('로컬에만 있음', { exact: true }).waitFor();
  await row('문서/깊이/원격.txt').getByText('원격에만 있음', { exact: true }).waitFor();
  await row('정리/경로 표식.txt').getByText('원격에만 있음', { exact: true }).waitFor();
  const blocked = row('문서/열수없음/보류.txt');
  await blocked.getByText('확인 필요', { exact: true }).waitFor();
  await blocked.getByText(/원격 목록 미확인/).waitFor();
  await row('문서/바뀐 경로').getByText(/원격 폴더 경로가 바뀌었습니다/).waitFor();
  assert.equal(await row('문서/바뀐 경로/경로 표식.txt').count(), 0);
  await filter.selectOption('all');
  const nested = row('문서/깊이/설정.txt');
  await nested.getByText('크기·수정 시각 일치', { exact: true }).waitFor();
  await nested.getByRole('button', { name: '문서/깊이/설정.txt 내용 비교', exact: true }).click();
  await nested.getByText('내용 다름', { exact: true }).waitFor();
  await compare.getByRole('button', { name: '동기화 계획', exact: true }).click();
  const plan = page.getByRole('dialog', { name: '동기화 계획 미리보기', exact: true });
  const planTable = plan.getByRole('table', { name: '동기화 계획', exact: true });
  const planRow = name => planTable.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  const direction = plan.getByRole('combobox', { name: '동기화 방향', exact: true });
  const deletions = plan.getByRole('checkbox', { name: '대상에만 있는 항목을 삭제 후보에 포함', exact: true });
  const exclusions = plan.getByRole('textbox', { name: '제외 패턴', exact: true });
  const planFilter = plan.getByRole('combobox', { name: '동기화 계획 필터', exact: true });
  await planRow('문서/깊이/지역.txt').getByText('파일 복사', { exact: true }).waitFor();
  await planRow('문서/깊이/설정.txt').getByText('파일 갱신', { exact: true }).waitFor();
  await planRow('문서/깊이/설정.txt').getByText('SHA-256이 다릅니다.', { exact: true }).waitFor();
  await planRow('문서/깊이/원격.txt').getByText('보존', { exact: true }).waitFor();
  await planRow('문서/열수없음/보류.txt').getByText('충돌', { exact: true }).waitFor();
  await planRow('Case.txt').getByText(/대소문자가 다른 이름/).waitFor();
  await deletions.check();
  await planRow('문서/깊이/원격.txt').getByText('삭제 후보', { exact: true }).waitFor();
  await exclusions.fill('**/원격.txt');
  await planFilter.selectOption('exclude');
  await planRow('문서/깊이/원격.txt').getByText('제외', { exact: true }).waitFor();
  await exclusions.fill('../*.txt');
  await plan.getByRole('alert').getByText(/상대 경로로 입력/).waitFor();
  assert.equal(await planTable.count(), 0);
  await exclusions.fill('');
  await planFilter.selectOption('all');
  await direction.selectOption('both');
  assert.equal(await deletions.isEnabled(), false);
  assert.equal(await deletions.isChecked(), false);
  await planRow('문서/깊이/원격.txt').getByText('파일 복사', { exact: true }).waitFor();
  await planRow('문서/깊이/원격.txt').getByText('로컬', { exact: true }).waitFor();
  await planRow('문서/깊이/설정.txt').getByText('충돌', { exact: true }).waitFor();
  await direction.selectOption('download');
  await planRow('문서/깊이/설정.txt').getByText('파일 갱신', { exact: true }).waitFor();
  await planRow('문서/깊이/지역.txt').getByText('보존', { exact: true }).waitFor();
  assert.equal(fs.readFileSync(path.join(local, '문서/깊이/설정.txt'), 'utf8'), 'left');
  assert.equal(fs.existsSync(path.join(local, '문서/깊이/원격.txt')), false);
  assert.equal(uploads.files.get(`${rootPath}/문서/깊이/설정.txt`).data.toString('utf8'), 'rght');
  assert.equal(uploads.files.has(`${rootPath}/문서/깊이/지역.txt`), false);
  assert.equal(uploads.files.has(`${rootPath}/문서/깊이/원격.txt`), true);
  await page.keyboard.press('Escape');
  await plan.waitFor({ state: 'hidden' });
  await compare.waitFor();
  uploads.unavailableDirectories.delete(`${rootPath}/문서/열수없음`);
  await refresh.click();
  await blocked.getByText('로컬에만 있음', { exact: true }).waitFor();

  fs.mkdirSync(path.join(local, '페이지 검증'));
  for (let index = 1; index <= 206; index++) localFile(`페이지 검증/항목 ${index}.txt`, '');
  await refresh.click();
  await filter.selectOption('local');
  const pagination = compare.getByRole('navigation', { name: '폴더 비교 결과 페이지', exact: true });
  await pagination.getByText('1 / 2 페이지', { exact: true }).waitFor();
  assert.equal(await table.getByRole('row').count(), 201);
  await pagination.getByRole('button', { name: '다음', exact: true }).click();
  await pagination.getByText('2 / 2 페이지', { exact: true }).waitFor();
  await row('페이지 검증/항목 206.txt').getByText('로컬에만 있음', { exact: true }).waitFor();
  await includeChildren.uncheck();
  await table.getByRole('columnheader', { name: '이름', exact: true }).waitFor();
  assert.equal(await row('문서/깊이/지역.txt').count(), 0);
  await compare.getByRole('button', { name: '닫기', exact: true }).click();
  uploads.aliases.delete(`${rootPath}/문서/바뀐 경로`);
  uploads.comparisonDirectories.clear();
  assert.deepEqual({ edits: uploads.edits, moves: uploads.moves, deletions: uploads.deletions }, before);
  for (const name of remoteFixtures) uploads.files.delete(name);
}

async function verifySyncAdditions(page, remote, localPane, local, uploads) {
  const rootPath = '/home/stackport/동기화 시험';
  const localRoot = path.join(local, '동기화 시험');
  fs.mkdirSync(path.join(localRoot, '송신'), { recursive: true });
  fs.mkdirSync(path.join(localRoot, '충돌 폴더'));
  fs.writeFileSync(path.join(localRoot, '송신/안내.bin'), 'local payload');
  fs.writeFileSync(path.join(localRoot, '충돌 폴더/건너뜀.bin'), 'must not copy');
  fs.writeFileSync(path.join(localRoot, '바뀐 원본.bin'), 'before');
  fs.writeFileSync(path.join(localRoot, '새 파일.bin'), 'new payload');
  uploads.comparisonDirectories.set(rootPath, []);
  uploads.comparisonDirectories.set(`${rootPath}/수신`, []);
  function remoteFile(relative, text) {
    const data = Buffer.from(text);
    uploads.files.set(`${rootPath}/${relative}`, { data, attrs: { ...file('').attrs, size: data.length } });
  }
  remoteFile('수신/값.bin', 'remote payload');
  const localPath = localPane.getByLabel('로컬 파일 경로', { exact: true });
  await localPath.fill(localRoot);
  await localPath.press('Enter');
  await localPane.getByRole('button', { name: '송신', exact: true }).waitFor();
  await remote.getByRole('button', { name: '원격 파일 새로고침' }).click();
  await remote.getByRole('button', { name: '동기화 시험', exact: true }).click();
  await remote.getByRole('button', { name: '수신', exact: true }).waitFor();
  await page.getByRole('button', { name: '폴더 비교', exact: true }).click();
  const comparison = page.getByRole('dialog', { name: '폴더 비교', exact: true });
  await comparison.getByRole('checkbox', { name: '하위 폴더 포함', exact: true }).check();
  await comparison.getByRole('columnheader', { name: '상대 경로', exact: true }).waitFor();
  await comparison.getByRole('button', { name: '동기화 계획', exact: true }).click();
  const plan = page.getByRole('dialog', { name: '동기화 계획 미리보기', exact: true });
  await plan.getByRole('combobox', { name: '동기화 방향', exact: true }).selectOption('both');
  await plan.getByRole('button', { name: '새 항목 실행 (8)', exact: true }).click();
  const start = plan.getByRole('button', { name: '확인하고 시작', exact: true });
  assert.equal(await start.isEnabled(), false);
  await plan.getByRole('textbox', { name: '운영 연결 확인', exact: true }).fill('PROD');

  remoteFile('새 파일.bin', 'existing target');
  uploads.comparisonDirectories.set(`${rootPath}/충돌 폴더`, []);
  fs.writeFileSync(path.join(localRoot, '바뀐 원본.bin'), 'changed length after comparison');
  await start.click();
  const result = plan.getByRole('table', { name: '동기화 실행 결과', exact: true });
  const resultRow = name => result.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  await plan.getByText('완료 4개 · 실패 3개 · 건너뜀 1개', { exact: true }).waitFor();
  await resultRow('바뀐 원본.bin').getByText(/원본의 크기 또는 수정 시각/).waitFor();
  await resultRow('새 파일.bin').getByText(/같은 이름/).waitFor();
  await resultRow('충돌 폴더/건너뜀.bin').getByText('건너뜀', { exact: true }).waitFor();
  await resultRow('수신/값.bin').getByText('완료', { exact: true }).waitFor();
  assert.equal(fs.readFileSync(path.join(localRoot, '수신/값.bin'), 'utf8'), 'remote payload');
  assert.equal(uploads.files.get(`${rootPath}/송신/안내.bin`).data.toString(), 'local payload');
  assert.equal(uploads.files.get(`${rootPath}/새 파일.bin`).data.toString(), 'existing target');
  assert.equal(uploads.files.has(`${rootPath}/충돌 폴더/건너뜀.bin`), false);
  assert.equal(uploads.files.has(`${rootPath}/바뀐 원본.bin`), false);
  assert.equal([...uploads.files.keys()].some(name => name.startsWith(rootPath) && name.includes('.stackport-upload-')), false);
  await plan.getByRole('button', { name: '닫기', exact: true }).click();
  await comparison.getByRole('columnheader', { name: '상대 경로', exact: true }).waitFor();
  await verifySyncReplacements(page, comparison, plan, localRoot, rootPath, uploads, remoteFile);
  await verifySyncDeletions(page, comparison, plan, localRoot, rootPath, uploads, remoteFile);
  await verifySyncStop(page, comparison, plan, localRoot, rootPath, uploads, remoteFile);
  await saveSyncProfile(comparison, plan);
  await comparison.getByRole('button', { name: '닫기', exact: true }).click();
  await remote.getByRole('button', { name: '송신', exact: true }).waitFor();
  await localPane.getByRole('button', { name: '수신', exact: true }).waitFor();
  await remote.getByRole('button', { name: '원격 파일 상위 폴더' }).click();
  await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  await localPane.getByRole('button', { name: '로컬 파일 상위 폴더' }).click();
  await localPane.getByText('로컬 파일.txt', { exact: true }).waitFor();
  await verifySavedSyncProfile(page, comparison, plan, localRoot, rootPath);
  for (const name of [...uploads.files.keys()]) if (name.startsWith(rootPath + '/')) uploads.files.delete(name);
  uploads.comparisonDirectories.clear();
}

async function saveSyncProfile(comparison, plan) {
  await comparison.getByRole('button', { name: '동기화 계획', exact: true }).click();
  await plan.getByRole('combobox', { name: '동기화 방향', exact: true }).selectOption('download');
  await plan.getByRole('checkbox', { name: '대상에만 있는 항목을 삭제 후보에 포함', exact: true }).check();
  await plan.getByRole('textbox', { name: '제외 패턴', exact: true }).fill('*.ignored\ncache/**');
  await plan.getByRole('button', { name: '프로필로 저장', exact: true }).click();
  await plan.getByLabel('새 동기화 프로필 이름').fill('파일 동기화 시험');
  await plan.getByRole('button', { name: '프로필 저장', exact: true }).click();
  await plan.getByRole('status').getByText('동기화 프로필 저장 완료 · 파일 동기화 시험', { exact: true }).waitFor();
  await plan.getByRole('button', { name: '닫기', exact: true }).click();
  await plan.waitFor({ state: 'detached' });
}

async function verifySavedSyncProfile(page, comparison, plan, localRoot, remoteRoot) {
  const relative = '중단 시험/프로필 저장 후 생성.bin';
  const fresh = path.join(localRoot, relative);
  fs.writeFileSync(fresh, 'new since profile save');
  const profiles = page.getByRole('dialog', { name: '동기화 프로필', exact: true });
  const showProfiles = page.getByRole('button', { name: '동기화 프로필', exact: true });
  await showProfiles.click();
  const saved = profiles.getByRole('listitem').filter({ hasText: '파일 동기화 시험' });
  await saved.getByText(remoteRoot, { exact: true }).waitFor();
  await saved.getByText('원격 → 로컬 · 하위 폴더 포함', { exact: true }).waitFor();
  await saved.getByRole('button', { name: '계획 새로 만들기', exact: true }).click();
  const row = plan.getByRole('table', { name: '동기화 계획', exact: true }).getByRole('row').filter({
    has: page.getByRole('rowheader', { name: relative, exact: true }),
  });
  await row.getByRole('cell', { name: '삭제 후보', exact: true }).waitFor();
  assert.equal(await plan.getByRole('combobox', { name: '동기화 방향', exact: true }).inputValue(), 'download');
  assert.equal(await plan.getByRole('checkbox', { name: '대상에만 있는 항목을 삭제 후보에 포함', exact: true }).isChecked(), true);
  assert.equal(await plan.getByRole('textbox', { name: '제외 패턴', exact: true }).inputValue(), '*.ignored\ncache/**');
  assert.equal(fs.readFileSync(fresh, 'utf8'), 'new since profile save');
  await plan.getByRole('button', { name: '닫기', exact: true }).click();
  await comparison.getByRole('button', { name: '닫기', exact: true }).click();

  await showProfiles.click();
  await saved.getByRole('button', { name: '프로필 삭제', exact: true }).click();
  await saved.getByRole('button', { name: '취소', exact: true }).click();
  await saved.getByRole('button', { name: '프로필 삭제', exact: true }).click();
  await saved.getByRole('button', { name: '프로필 삭제 확인', exact: true }).click();
  await profiles.getByText('동기화 계획에서 프로필을 저장할 수 있습니다.', { exact: true }).waitFor();
  await profiles.getByRole('button', { name: '닫기', exact: true }).click();
}

async function verifySyncReplacements(page, comparison, plan, localRoot, remoteRoot, uploads, remoteFile) {
  const editCount = uploads.edits;
  const uploadRace = '01-원격 경합.bin';
  const uploadOk = '02-원격 갱신.bin';
  const downloadSourceRace = '01-로컬 원본 경합.bin';
  const downloadTargetRace = '02-로컬 대상 경합.bin';
  const downloadOk = '03-로컬 갱신.bin';
  const mtime = 1700000100;
  function localFile(name, content) {
    const target = path.join(localRoot, name);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, mtime, mtime);
  }
  const localValue = name => fs.readFileSync(path.join(localRoot, name), 'utf8');
  const remoteValue = name => uploads.files.get(`${remoteRoot}/${name}`);
  function uploadFixture(name) {
    localFile(name, 'new-local');
    remoteFile(name, 'old-bytes');
  }
  function downloadFixture(name) {
    localFile(name, 'old-bytes');
    remoteFile(name, 'new-remote');
  }
  for (const name of [uploadRace, uploadOk]) uploadFixture(name);
  for (const name of [downloadSourceRace, downloadTargetRace, downloadOk]) downloadFixture(name);

  const earlierItems = ['송신', '수신', '충돌 폴더', '바뀐 원본.bin', '새 파일.bin'];
  const result = plan.getByRole('table', { name: '동기화 실행 결과', exact: true });
  const resultRow = name => result.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  async function verify(direction, excludes, count) {
    await comparison.getByRole('button', { name: '동기화 계획', exact: true }).click();
    await plan.getByRole('combobox', { name: '동기화 방향', exact: true }).selectOption(direction);
    await plan.getByRole('textbox', { name: '제외 패턴', exact: true }).fill([...earlierItems, ...excludes].join('\n'));
    const button = plan.getByRole('button', { name: `동기화 실행 (${count})`, exact: true });
    assert.equal(await button.count(), 0);
    await plan.getByRole('button', { name: `갱신 후보 검증 (${count})`, exact: true }).click();
    await button.click();
    return plan.getByRole('button', { name: '확인하고 시작', exact: true });
  }
  const refresh = comparison.getByRole('button', { name: '다시 비교', exact: true });
  const relative = comparison.getByRole('columnheader', { name: '상대 경로', exact: true });
  await refresh.click();
  await relative.waitFor();
  const upload = await verify('upload', [downloadSourceRace, downloadTargetRace, downloadOk], 2);
  assert.equal(await upload.isEnabled(), false);
  await plan.getByRole('textbox', { name: '운영 연결 확인', exact: true }).fill('PROD');
  uploads.editRace = () => { remoteValue(uploadRace).data = Buffer.from('live-edit'); };
  await upload.click();
  await plan.getByText('완료 1개 · 실패 1개 · 건너뜀 0개', { exact: true }).waitFor();
  await resultRow(uploadRace).getByText(/대상 파일이 바뀌었습니다/).waitFor();
  await resultRow(uploadOk).getByText('완료', { exact: true }).waitFor();
  assert.equal(remoteValue(uploadRace).data.toString(), 'live-edit');
  assert.equal(remoteValue(uploadOk).data.toString(), 'new-local');
  assert.equal(remoteValue(uploadOk).attrs.mode & 0o777, 0o640);
  assert.equal(remoteValue(uploadOk).attrs.uid, 42);
  assert.equal(remoteValue(uploadOk).attrs.gid, 9);
  assert.equal(uploads.edits, editCount + 1);
  uploads.edits = editCount;
  await plan.getByRole('button', { name: '닫기', exact: true }).click();
  await relative.waitFor();
  const download = await verify('download', [uploadRace, uploadOk], 3);
  assert.equal(await download.isEnabled(), true);
  remoteValue(downloadSourceRace).data = Buffer.from('new-change');
  localFile(downloadTargetRace, 'live-edit');
  await download.click();
  await plan.getByText('완료 1개 · 실패 2개 · 건너뜀 0개', { exact: true }).waitFor();
  await resultRow(downloadSourceRace).getByText(/원본 파일의 SHA-256이 바뀌었습니다/).waitFor();
  await resultRow(downloadTargetRace).getByText(/대상 파일이 바뀌었습니다/).waitFor();
  await resultRow(downloadOk).getByText('완료', { exact: true }).waitFor();
  assert.equal(localValue(downloadSourceRace), 'old-bytes');
  assert.equal(localValue(downloadTargetRace), 'live-edit');
  assert.equal(localValue(downloadOk), 'new-remote');
  assert.equal(fs.readdirSync(localRoot).some(name => name.startsWith('.stackport-download-') || name.startsWith('.stackport-sync-')), false);
  assert.equal([...uploads.files.keys()].some(name => name.startsWith(remoteRoot) && name.includes('.stackport-upload-')), false);
  await plan.getByRole('button', { name: '닫기', exact: true }).click();
  await relative.waitFor();
}

async function verifySyncDeletions(page, comparison, plan, localRoot, remoteRoot, uploads, remoteFile) {
  const previousDeletions = uploads.deletions;
  const excluded = fs.readdirSync(localRoot);
  const relative = comparison.getByRole('columnheader', { name: '상대 경로', exact: true });
  const refresh = comparison.getByRole('button', { name: '다시 비교', exact: true });
  const result = plan.getByRole('table', { name: '동기화 실행 결과', exact: true });
  const resultRow = name => result.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  const confirmation = page.getByRole('alertdialog', { name: '동기화 계획 미리보기', exact: true });
  const start = confirmation.getByRole('button', { name: '확인하고 시작', exact: true });
  function localFile(name, data) {
    const destination = path.join(localRoot, name);
    fs.writeFileSync(destination, data);
    fs.utimesSync(destination, 1700000200, 1700000200);
  }
  async function open(direction, exclude) {
    await refresh.click();
    await relative.waitFor();
    await comparison.getByRole('button', { name: '동기화 계획', exact: true }).click();
    await plan.getByRole('combobox', { name: '동기화 방향', exact: true }).selectOption(direction);
    await plan.getByRole('textbox', { name: '제외 패턴', exact: true }).fill([...excluded, '*.tmp', ...exclude].join('\n'));
    await plan.getByRole('checkbox', { name: '대상에만 있는 항목을 삭제 후보에 포함', exact: true }).check();
  }
  async function verify(candidates, ready, held) {
    await plan.getByRole('button', { name: `삭제 후보 검증 (${candidates})`, exact: true }).click();
    await plan.getByText(`삭제 검증 ${ready}개 완료 · 보존 ${held}개`, { exact: false }).waitFor();
    await plan.getByRole('button', { name: `동기화 실행 (${ready})`, exact: true }).click();
    assert.equal(await start.isEnabled(), false);
  }
  async function finish() {
    await plan.getByRole('button', { name: '닫기', exact: true }).click();
    await relative.waitFor();
  }

  const remoteBase = '삭제 시험';
  fs.mkdirSync(path.join(localRoot, remoteBase));
  for (const suffix of ['', '/원격 폴더', '/빈폴더 경합', '/보존 폴더']) {
    uploads.comparisonDirectories.set(`${remoteRoot}/${remoteBase}${suffix}`, []);
  }
  for (const name of ['버릴 파일.bin', '원격 폴더/아이.bin', '원격 대상 경합.bin', '원격 기준 생김.bin', '검증 전 변경.bin', '보존 폴더/keep.tmp']) {
    remoteFile(`${remoteBase}/${name}`, 'before');
  }
  await open('upload', []);
  remoteFile(`${remoteBase}/검증 전 변경.bin`, 'changed before reading');
  await verify(7, 6, 1);
  const production = confirmation.getByRole('textbox', { name: '운영 연결 확인', exact: true });
  const permanent = confirmation.getByRole('textbox', { name: '영구 삭제 확인', exact: true });
  await permanent.fill('삭제');
  assert.equal(await start.isEnabled(), false);
  await production.fill('PROD');
  localFile(`${remoteBase}/원격 기준 생김.bin`, 'new source');
  uploads.files.get(`${remoteRoot}/${remoteBase}/원격 대상 경합.bin`).data = Buffer.from('edited');
  remoteFile(`${remoteBase}/빈폴더 경합/.숨긴 조각`, 'new child');
  await start.click();
  await plan.getByText('완료 3개 · 실패 3개 · 건너뜀 0개', { exact: true }).waitFor();
  await resultRow(`${remoteBase}/원격 폴더`).getByText('영구 삭제', { exact: true }).waitFor();
  await resultRow(`${remoteBase}/원격 기준 생김.bin`).getByText(/같은 경로가 생겼습니다/).waitFor();
  await resultRow(`${remoteBase}/원격 대상 경합.bin`).getByText(/삭제 대상이 바뀌었습니다/).waitFor();
  await resultRow(`${remoteBase}/빈폴더 경합`).getByText(/빈 폴더만 삭제/).waitFor();
  assert.equal(uploads.files.has(`${remoteRoot}/${remoteBase}/버릴 파일.bin`), false);
  assert.equal(uploads.files.has(`${remoteRoot}/${remoteBase}/원격 폴더/아이.bin`), false);
  assert.equal(uploads.comparisonDirectories.has(`${remoteRoot}/${remoteBase}/원격 폴더`), false);
  for (const name of ['원격 기준 생김.bin', '원격 대상 경합.bin', '빈폴더 경합/.숨긴 조각', '검증 전 변경.bin', '보존 폴더/keep.tmp']) {
    assert.equal(uploads.files.has(`${remoteRoot}/${remoteBase}/${name}`), true);
  }
  assert.equal(uploads.deletions, previousDeletions + 3);
  uploads.deletions = previousDeletions;
  await finish();

  const localBase = '로컬 삭제 시험';
  fs.mkdirSync(path.join(localRoot, localBase, '로컬 폴더'), { recursive: true });
  uploads.comparisonDirectories.set(`${remoteRoot}/${localBase}`, []);
  for (const name of ['버릴 파일.txt', '로컬 폴더/아이.txt', '기준 다시 생김.txt', '대상 변경.txt']) localFile(`${localBase}/${name}`, 'before');
  await open('download', [remoteBase]);
  await verify(5, 5, 0);
  assert.equal(await production.count(), 0);
  await permanent.fill('삭제');
  remoteFile(`${localBase}/기준 다시 생김.txt`, 'new source');
  localFile(`${localBase}/대상 변경.txt`, 'edited');
  await start.click();
  await plan.getByText('완료 3개 · 실패 2개 · 건너뜀 0개', { exact: true }).waitFor();
  await resultRow(`${localBase}/로컬 폴더`).getByText('영구 삭제', { exact: true }).waitFor();
  assert.equal(fs.existsSync(path.join(localRoot, localBase, '버릴 파일.txt')), false);
  assert.equal(fs.existsSync(path.join(localRoot, localBase, '로컬 폴더')), false);
  assert.equal(fs.readFileSync(path.join(localRoot, localBase, '기준 다시 생김.txt'), 'utf8'), 'before');
  assert.equal(fs.readFileSync(path.join(localRoot, localBase, '대상 변경.txt'), 'utf8'), 'edited');
  await finish();
}

async function verifySyncStop(page, comparison, plan, localRoot, remoteRoot, uploads, remoteFile) {
  const excluded = fs.readdirSync(localRoot);
  const folder = '중단 시험';
  const localBase = path.join(localRoot, folder);
  const remoteBase = `${remoteRoot}/${folder}`;
  fs.mkdirSync(localBase);
  fs.writeFileSync(path.join(localBase, '01-현재 복사.bin'), 'in-flight upload');
  fs.writeFileSync(path.join(localBase, '02-다음 복사.bin'), 'do not copy');
  uploads.comparisonDirectories.set(remoteBase, []);
  remoteFile(`${folder}/03-삭제 후보.bin`, 'keep this file');

  const relative = comparison.getByRole('columnheader', { name: '상대 경로', exact: true });
  await comparison.getByRole('button', { name: '다시 비교', exact: true }).click();
  await relative.waitFor();
  await comparison.getByRole('button', { name: '동기화 계획', exact: true }).click();
  await plan.getByRole('textbox', { name: '제외 패턴', exact: true }).fill(excluded.join('\n'));
  await plan.getByRole('checkbox', { name: '대상에만 있는 항목을 삭제 후보에 포함', exact: true }).check();
  await plan.getByRole('button', { name: '삭제 후보 검증 (1)', exact: true }).click();
  await plan.getByRole('button', { name: '동기화 실행 (3)', exact: true }).click();
  const confirmation = page.getByRole('alertdialog', { name: '동기화 계획 미리보기', exact: true });
  await confirmation.getByRole('textbox', { name: '운영 연결 확인', exact: true }).fill('PROD');
  await confirmation.getByRole('textbox', { name: '영구 삭제 확인', exact: true }).fill('삭제');
  const held = new Promise(resolve => { uploads.holdWrite = resolve; });
  await confirmation.getByRole('button', { name: '확인하고 시작', exact: true }).click();
  const release = await Promise.race([held, new Promise((_, reject) => {
    setTimeout(() => reject(new Error('The first synchronization write was not held.')), 5000).unref();
  })]);
  await confirmation.getByRole('button', { name: '남은 작업 중단', exact: true }).click();
  await confirmation.getByText('현재 항목을 마친 뒤 중단합니다.', { exact: true }).waitFor();
  release();
  await plan.getByText('완료 1개 · 실패 0개 · 건너뜀 2개', { exact: true }).waitFor();
  await plan.getByText('진행 중이던 항목을 마친 뒤 남은 작업을 중단했습니다.', { exact: true }).waitFor();
  assert.equal(uploads.files.get(`${remoteBase}/01-현재 복사.bin`).data.toString(), 'in-flight upload');
  assert.equal(uploads.files.has(`${remoteBase}/02-다음 복사.bin`), false);
  assert.equal(uploads.files.get(`${remoteBase}/03-삭제 후보.bin`).data.toString(), 'keep this file');
  await plan.getByRole('button', { name: '닫기', exact: true }).click();
  await relative.waitFor();
}

async function verifyPreviews(page, remote, local, uploads) {
  const dialog = page.getByRole('dialog', { name: '파일 미리보기' });
  const open = async (pane, name) => {
    const button = pane.getByRole('button', { name: `${name} 미리보기`, exact: true });
    await button.click();
    await dialog.waitFor();
    return button;
  };
  const close = async () => {
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'detached' });
  };

  const localButton = await open(local, '로컬 문서.json');
  const json = dialog.locator('pre[aria-label="JSON 들여쓰기"]');
  await json.waitFor();
  assert.equal(await json.textContent(), '{\n  "제목": "보고서",\n  "id": 90071992547409931234,\n  "id": 1.2300e+25\n}');
  await dialog.getByRole('button', { name: '원문', exact: true }).click();
  const source = dialog.getByLabel('UTF-8 원문', { exact: true });
  assert.equal(await source.textContent(), jsonSource);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await localButton.evaluate(button => button === document.activeElement), true);

  await open(remote, '보고서.html');
  await source.waitFor();
  assert.equal(await source.textContent(), htmlSource);
  assert.equal(await source.locator('strong').count(), 0);
  await close();

  const csvSource = '이름,값,설명\r\n"숨은, 쉼표",=1+1,"첫 줄\r\n둘째 줄"\r\n"<b>문자</b>","""인용""",';
  const xmlSource = '<?xml version="1.0"?><보고서 xmlns:h="http://www.w3.org/1999/xhtml" id="raw&amp;값"><항목>한글 &lt;값&gt;</항목><h:img src="http://127.0.0.1:9/stackport-preview-resource"/><h:img src="/stackport-preview-same-origin"/><![CDATA[<b>데이터</b>]]></보고서>';
  const dtdSource = '<!DOCTYPE 보고서 SYSTEM "http://127.0.0.1:9/stackport-preview-dtd"><보고서/>';
  const piSource = '<?xml-stylesheet href="http://127.0.0.1:9/stackport-preview-style"?><보고서/>';
  const fixtures = new Map([
    ['표 자료.csv', csvSource], ['구조 문서.xml', xmlSource], ['DTD 자료.xml', dtdSource], ['스타일 지시.xml', piSource],
    ['잘못된 자료.xml', '<root><child></root>'], ['큰 표.csv', 'name,value\r\n' + '값,항목\r\n'.repeat(8000)],
  ]);
  for (const [name, content] of fixtures) {
    const data = Buffer.from(content);
    uploads.files.set(`/home/stackport/${name}`, { data, attrs: { ...file('').attrs, size: data.length } });
  }
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();
  const resourceRequests = [];
  const watch = request => { if (request.url().includes('stackport-preview-')) resourceRequests.push(request.url()); };
  page.on('request', watch);
  try {
    await open(remote, '표 자료.csv');
    const csv = dialog.getByRole('table', { name: 'CSV 표', exact: true });
    await csv.getByRole('cell', { name: '숨은, 쉼표', exact: true }).waitFor();
    await csv.getByRole('cell', { name: '=1+1', exact: true }).waitFor();
    await csv.getByText('"인용"', { exact: true }).waitFor();
    assert.equal(await csv.locator('tbody tr').nth(1).locator('td').nth(2).textContent(), '첫 줄\r\n둘째 줄');
    assert.equal(await csv.locator('tbody tr').nth(2).locator('td').first().textContent(), '<b>문자</b>');
    assert.equal(await csv.locator('tbody tr').nth(2).locator('td').last().textContent(), '');
    assert.equal(await csv.locator('td b, td a').count(), 0);
    await dialog.getByRole('button', { name: '원문', exact: true }).click();
    assert.equal(await source.textContent(), csvSource);
    await close();

    await open(remote, '구조 문서.xml');
    const tree = dialog.getByRole('region', { name: 'XML 구조', exact: true });
    await tree.getByText('<보고서>', { exact: true }).waitFor();
    await tree.getByText('raw&값', { exact: true }).waitFor();
    await tree.getByText('<항목>', { exact: true }).click();
    await tree.getByText('한글 <값>', { exact: true }).waitFor();
    await tree.getByText('<![CDATA[<b>데이터</b>]]>', { exact: true }).waitFor();
    assert.equal(await tree.locator('img, a, script').count(), 0);
    await dialog.getByRole('button', { name: '원문', exact: true }).click();
    assert.equal(await source.textContent(), xmlSource);
    await close();

    for (const [name, reason] of [['DTD 자료.xml', /DTD/], ['스타일 지시.xml', /처리 지시문/],
      ['잘못된 자료.xml', /올바른 XML 형식/], ['큰 표.csv', /파일의 일부를 읽어/]]) {
      await open(remote, name);
      await dialog.getByRole('status').getByText(reason).waitFor();
      assert.ok((await source.textContent()).startsWith(fixtures.get(name).slice(0, 80)), name);
      assert.equal(await dialog.getByRole('group', { name: '미리보기 방식' }).count(), 0);
      await close();
    }
    assert.deepEqual(resourceRequests, []);
  } finally {
    page.off('request', watch);
    for (const name of fixtures.keys()) uploads.files.delete(`/home/stackport/${name}`);
  }
  await remote.getByRole('button', { name: '원격 파일 새로고침', exact: true }).click();

  await open(remote, '미리보기.png');
  const image = dialog.getByRole('img', { name: '미리보기.png' });
  await image.waitFor();
  await page.waitForFunction(() => document.querySelector('img[alt="미리보기.png"]')?.naturalWidth === 1);
  await close();

  await open(remote, '전송.bin');
  await dialog.getByText(/처음 4,096 B 표시/).waitFor();
  const hex = await dialog.getByLabel('HEX', { exact: true }).textContent();
  assert.ok(hex.startsWith('00000000  00 01 02 03'));
  assert.ok(hex.split('\n').at(-2).startsWith('00000FF0'));
  await close();

  await open(remote, '빈 파일.txt');
  await dialog.getByText('빈 파일입니다.', { exact: true }).waitFor();
  await close();

  await open(remote, '전송 중 수정.txt');
  await dialog.getByRole('alert').getByText(/미리보기 중 변경되었습니다/).waitFor();
  await close();
}

async function verifyDownloads(page, remote, local) {
  const dialog = page.getByRole('dialog', { name: '원격 파일 다운로드' });
  const destination = dialog.getByLabel('로컬 저장 경로');
  const start = dialog.getByRole('button', { name: '다운로드', exact: true });
  const done = page.getByRole('status').getByText('다운로드 완료', { exact: true });
  const close = () => dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  const click = name => remote.getByRole('button', { name: `${name} 다운로드`, exact: true }).click();
  const noPartials = () => assert.equal(fs.readdirSync(local).filter(name => name.startsWith('.stackport-download-')).length, 0);

  await click('전송.bin');
  const complete = path.join(local, '전송.bin');
  assert.equal(path.normalize(await destination.inputValue()).toLowerCase(), complete.toLowerCase());
  await start.click();
  await done.waitFor();
  const expected = downloadFixtures.get('전송.bin').data;
  assert.deepEqual(fs.readFileSync(complete), expected);
  await page.getByText('SHA-256', { exact: true }).click();
  await page.getByText(createHash('sha256').update(expected).digest('hex'), { exact: true }).waitFor();
  noPartials();

  await click('빈 파일.txt');
  await start.click();
  await done.waitFor();
  assert.equal(fs.statSync(path.join(local, '빈 파일.txt')).size, 0);

  await click('전송.bin');
  await start.click();
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  assert.deepEqual(fs.readFileSync(complete), expected);
  await close();

  const slow = path.join(local, '느린 파일.bin');
  await click('느린 파일.bin');
  await start.click();
  await dialog.getByText(/KiB\/s/).waitFor();
  assert.equal(fs.existsSync(slow), false);
  await dialog.getByRole('button', { name: '다운로드 중단' }).click();
  await dialog.getByText('다운로드가 중단되었습니다.', { exact: true }).waitFor();
  assert.equal(fs.existsSync(slow), false);
  noPartials();

  await start.click();
  await dialog.getByText(/KiB\/s/).waitFor();
  fs.writeFileSync(slow, 'keep');
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  assert.equal(fs.readFileSync(slow, 'utf8'), 'keep');
  noPartials();
  await close();

  for (const [name, error] of [['전송 중 수정.txt', /전송 중 변경/], ['잘린 파일.txt', /예상 크기보다 먼저 끝/]]) {
    await click(name);
    await start.click();
    await dialog.getByRole('alert').getByText(error).waitFor();
    assert.equal(fs.existsSync(path.join(local, name)), false);
    noPartials();
    await close();
  }
}

async function verifyUploads(page, remote, localPane, local, uploads) {
  const dialog = page.getByRole('dialog', { name: '로컬 파일 업로드' });
  const filename = dialog.getByLabel('원격 파일 이름');
  const start = dialog.getByRole('button', { name: '업로드', exact: true });
  const done = page.getByRole('status').getByText('업로드 완료', { exact: true });
  const close = () => dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  const noPartials = () => assert.ok(Array.from(uploads.files.keys()).every(name => !path.posix.basename(name).startsWith('.stackport-upload-')));
  const payload = Buffer.from(Array.from({ length: 310_000 }, (_, index) => index % 197));
  fs.writeFileSync(path.join(local, '업로드.bin'), payload);
  fs.writeFileSync(path.join(local, '로컬 빈 파일.txt'), '');
  await localPane.getByRole('button', { name: '로컬 파일 새로고침' }).click();
  await remote.getByRole('button', { name: '문서', exact: true }).click();
  await remote.getByText('보고서.txt', { exact: true }).waitFor();
  const directoryPath = '/home/stackport/문서';
  const open = () => localPane.getByRole('button', { name: '업로드.bin 업로드', exact: true }).click();

  await open();
  await dialog.getByText(directoryPath, { exact: false }).waitFor();
  await filename.fill('../escape.bin');
  await start.click();
  await dialog.getByRole('alert').getByText(/경로 구분자/).waitFor();
  assert.equal(uploads.files.size, 0);
  await filename.fill('새 원격 파일.bin');
  await start.click();
  await done.waitFor();
  await remote.getByText('새 원격 파일.bin', { exact: true }).waitFor();
  const saved = uploads.files.get(`${directoryPath}/새 원격 파일.bin`);
  assert.deepEqual(saved.data, payload);
  assert.equal(saved.attrs.mode & 0o777, 0o600);
  await page.getByText('SHA-256', { exact: true }).click();
  await page.getByText(createHash('sha256').update(payload).digest('hex'), { exact: true }).waitFor();
  noPartials();

  await localPane.getByRole('button', { name: '로컬 빈 파일.txt 업로드', exact: true }).click();
  await start.click();
  await done.waitFor();
  assert.equal(uploads.files.get(`${directoryPath}/로컬 빈 파일.txt`).data.length, 0);

  await open();
  await filename.fill('새 원격 파일.bin');
  await start.click();
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  assert.deepEqual(saved.data, payload);
  noPartials();
  await close();

  await open();
  await filename.fill('중단.bin');
  let releaseWrite;
  uploads.holdWrite = respond => {
    uploads.holdWrite = next => { releaseWrite = next; };
    setTimeout(respond, 240);
  };
  await start.click();
  try {
    await dialog.getByText(/KiB\/s/).waitFor();
    for (let retries = 0; retries < 40 && !releaseWrite; retries++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(releaseWrite, 'The synthetic server did not pause the upload write.');
    await dialog.getByRole('button', { name: '업로드 중단' }).click();
    await dialog.getByText('업로드 중단을 요청했습니다.', { exact: true }).waitFor();
  } finally {
    uploads.holdWrite = null;
    releaseWrite?.();
  }
  await dialog.getByText('업로드가 중단되었습니다.', { exact: true }).waitFor();
  assert.equal(uploads.files.has(`${directoryPath}/중단.bin`), false);
  noPartials();

  await filename.fill('검증 실패.bin');
  uploads.behavior = 'corrupt';
  await start.click();
  await dialog.getByRole('alert').getByText(/SHA-256/).waitFor();
  assert.equal(uploads.files.has(`${directoryPath}/검증 실패.bin`), false);
  noPartials();

  await filename.fill('게시 충돌.bin');
  uploads.behavior = 'collision';
  await start.click();
  await dialog.getByRole('alert').getByText(/같은 이름/).waitFor();
  assert.equal(uploads.files.get(`${directoryPath}/게시 충돌.bin`).data.toString('utf8'), 'keep');
  noPartials();
  await close();
}

main().catch(error => { console.error(error); process.exit(1); });
