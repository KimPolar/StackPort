// Only for rfd's native tool and output folder dialogs in a disposable StackPort test instance.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const run = require('node:util').promisify(execFile);

const picker = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$condition = [System.Windows.Automation.PropertyCondition]
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$target = Get-Process -Id ([int]$env:STACKPORT_TEST_WINDOW_PID)
$root = [IO.Path]::GetFullPath($env:STACKPORT_TEST_ROOT).TrimEnd('\') + '\'
$fixture = [IO.Path]::GetFullPath($env:STACKPORT_TEST_PICKER_FIXTURE)
$folder = $env:STACKPORT_TEST_PICKER_KIND -eq 'folder'
$cancel = $folder -and $env:STACKPORT_TEST_PICKER_CANCEL -eq '1'
function Assert-IsolatedToolPicker {
  if ($target.HasExited -or $target.Path -ne ($root + 'stackport.exe') -or
      $target.Path -ne $env:STACKPORT_TEST_APP_EXE -or $fixture -eq $target.Path -or
      !$fixture.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or
      ($folder -and ![IO.Directory]::Exists($fixture)) -or
      (!$folder -and ([IO.Path]::GetExtension($fixture) -ne '.exe' -or ![IO.File]::Exists($fixture)))) {
    throw 'Unexpected app or fixture for the isolated tool picker'
  }
}
Assert-IsolatedToolPicker
$process = $condition::new($element::ProcessIdProperty, $target.Id)
$caption = if ($folder) { '결과 파일을 저장할 폴더 선택' } else { '명령줄 도구 선택' }
$title = $condition::new($element::NameProperty, $caption)
$class = $condition::new($element::ClassNameProperty, '#32770')
$match = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]]@($process, $title, $class))
# Windows may expose the native file field and buttons as generic UIA panes.
# Address only the file-name edit and Open button in this exact picker.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ToolPickerTest {
  delegate bool EnumProc(IntPtr hwnd, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr param);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr wparam, string value);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr wparam, IntPtr lparam);
  public static bool SelectFile(IntPtr dialog, int pid, string filename, bool folder, bool cancel) {
    IntPtr field = IntPtr.Zero, ok = IntPtr.Zero;
    int owner;
    GetWindowThreadProcessId(dialog, out owner);
    if (owner != pid) throw new InvalidOperationException("Unexpected picker process");
    if (cancel) return PostMessage(dialog, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
    EnumChildWindows(dialog, (hwnd, param) => {
      int childPid;
      GetWindowThreadProcessId(hwnd, out childPid);
      if (childPid != pid) return true;
      var name = new StringBuilder(128);
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() == "Button" && GetDlgCtrlID(hwnd) == 1) ok = hwnd;
      if (name.ToString() == "Edit") {
        // FOS_PICKFOLDERS exposes edt1 directly. Open files use cmb13's child edit.
        if (folder && GetDlgCtrlID(hwnd) == 1152) field = hwnd;
        for (IntPtr parent = GetParent(hwnd); parent != IntPtr.Zero && parent != dialog; parent = GetParent(parent)) {
          if (GetDlgCtrlID(parent) == 1148) { field = hwnd; break; }
        }
      }
      return true;
    }, IntPtr.Zero);
    if (field == IntPtr.Zero || ok == IntPtr.Zero) return false;
    if (SendMessage(field, 0x000C, IntPtr.Zero, filename) == IntPtr.Zero) return false;
    return PostMessage(ok, 0x00F5, IntPtr.Zero, IntPtr.Zero);
  }
}
'@

function Find-ToolPicker {
  # An owned dialog may appear under the main window in the automation tree.
  $windows = $element::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $process)
  foreach ($window in $windows) {
    $dialog = $window.FindFirst([System.Windows.Automation.TreeScope]::Element, $match)
    if ($dialog) { return $dialog }
  }
  foreach ($window in $windows) {
    $dialog = $window.FindFirst($descendants, $match)
    if ($dialog) { return $dialog }
  }
}

$clock = [Diagnostics.Stopwatch]::StartNew()
$dialog = $null
$stage = 'waiting for the isolated native dialog'
try {
  while ($clock.ElapsedMilliseconds -lt 14000) {
    Assert-IsolatedToolPicker
    if (!$dialog) { $dialog = Find-ToolPicker }
    if ($dialog) {
      $stage = 'waiting for the file name and Open controls'
      if ([ToolPickerTest]::SelectFile([IntPtr]$dialog.Current.NativeWindowHandle, $target.Id, $fixture, $folder, $cancel)) {
        $stage = 'waiting for the picker to close'
        while ($clock.ElapsedMilliseconds -lt 14000) {
          Start-Sleep -Milliseconds 100
          if (!(Find-ToolPicker)) { exit 0 }
        }
        break
      }
    }
    Start-Sleep -Milliseconds 100
  }
  throw 'Timed out'
} catch {
  $failure = $_.Exception.Message
  if ($dialog -and !$target.HasExited) {
    try { $dialog.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close() } catch {}
  }
  [Console]::Error.WriteLine("Tool picker failed while $stage. $failure")
  exit 1
}
`;

async function pick(page, trigger, file, folder, cancel) {
  const { STACKPORT_TEST_ROOT: directory, STACKPORT_TEST_APP_EXE: app, STACKPORT_TEST_WINDOW_PID: pid } = process.env;
  assert.equal(process.platform, 'win32');
  assert.ok(/^[1-9]\d*$/.test(pid) && Number(pid) <= 0x7fffffff);
  assert.ok(directory && /^[a-z]:[\\/]/i.test(directory) && path.dirname(directory) !== directory);
  const root = fs.realpathSync.native(directory);
  assert.notEqual(path.parse(root).root, root);
  function isolated(value) {
    assert.ok(value && path.isAbsolute(value));
    const actual = fs.realpathSync.native(value);
    const relative = path.relative(root, actual);
    assert.ok(relative && relative !== '..' && !relative.startsWith('..\\') && !path.isAbsolute(relative));
    return actual;
  }
  assert.equal(path.relative(root, isolated(app)).toLowerCase(), 'stackport.exe');
  const fixture = isolated(file);
  assert.ok(!fixture.includes(':', 2) && path.relative(app, fixture));
  if (folder) assert.ok(fs.statSync(fixture).isDirectory());
  else {
    assert.equal(path.extname(fixture).toLowerCase(), '.exe');
    assert.ok(fs.statSync(fixture).isFile());
  }
  const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
  isolated(runtime.data_directory);
  await trigger.click({ timeout: 8000 });
  // Never send global keystrokes or change desktop focus. Pass paths as data.
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', picker], {
      env: { ...process.env, STACKPORT_TEST_ROOT: root, STACKPORT_TEST_PICKER_FIXTURE: fixture,
        STACKPORT_TEST_PICKER_KIND: folder ? 'folder' : 'tool', STACKPORT_TEST_PICKER_CANCEL: cancel ? '1' : '0' },
      windowsHide: true, timeout: 20000, encoding: 'utf8',
    });
  } catch (error) {
    throw new Error(error.killed ? 'Native tool picker exceeded 20 seconds.' :
      (error.stderr || error.stdout || 'Could not start the native tool picker helper.').trim());
  }
}

module.exports = (page, trigger, file) => pick(page, trigger, file, false, false);
module.exports.pickFolder = (page, trigger, folder, { cancel = false } = {}) => pick(page, trigger, folder, true, cancel);
