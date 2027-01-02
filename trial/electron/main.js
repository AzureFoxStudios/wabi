const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const w = new BrowserWindow({ x: 100, y: 50, width: 1200, height: 800, useContentSize: true, frame: false, backgroundColor: '#1c1c1f', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  console.log('XID', w.getNativeWindowHandle().readUInt32LE(0)); console.log('UA', w.webContents.getUserAgent());
  w.loadURL(process.argv.at(-1));
});
