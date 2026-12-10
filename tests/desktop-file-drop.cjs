async function emitDesktopFileDrop(page, target, paths) {
  const position = await target.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return {
      x: Math.round((bounds.left + bounds.width / 2) * window.devicePixelRatio),
      y: Math.round((bounds.top + bounds.height / 2) * window.devicePixelRatio),
    };
  });
  await page.evaluate(async payload => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const target = { kind: 'Webview', label: 'main' };
    await invoke('plugin:event|emit_to', { target, event: 'tauri://drag-enter', payload });
    await invoke('plugin:event|emit_to', { target, event: 'tauri://drag-drop', payload });
  }, { paths, position });
}

module.exports = { emitDesktopFileDrop };
