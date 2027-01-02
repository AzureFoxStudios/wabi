// Trial: Discord's page in a window that somebody else puts into theirs. Lines of JSON on stdin and stdout.
const { app, BrowserWindow } = require('electron');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
app.whenReady().then(() => {
  const w = new BrowserWindow({ show: false, width: 1000, height: 700, frame: false, resizable: true, skipTaskbar: true, backgroundColor: '#1c1c1f', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: true } });
  say({ xid: w.getNativeWindowHandle().readUInt32LE(0) });
  w.on('page-title-updated', (_, title) => say({ title }));
  for (const e of ['focus', 'blur', 'resize']) w.on(e, () => say({ event: e, bounds: w.getContentBounds() }));
  w.webContents.on('before-mouse-event', (_, m) => { if (m.type === 'mouseDown') say({ pressed: [m.x, m.y] }); });
  w.webContents.on('render-process-gone', (_, d) => say({ gone: d.reason }));
  w.loadURL(process.argv.at(-1));
  let rest = '';
  process.stdin.on('data', (d) => { const l = (rest + d).split('\n'); rest = l.pop(); for (const one of l) { const c = JSON.parse(one); if (c.show) w.showInactive(); if (c.load) w.loadURL(c.load); if (c.size) w.setContentBounds({ x: 0, y: 0, width: c.size[0], height: c.size[1] }); } });
  process.stdin.on('end', () => app.exit(0));
});
app.on('window-all-closed', () => app.quit());
