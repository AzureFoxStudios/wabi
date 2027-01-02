// Discord's own page in Chromium, for Wabi on Linux (src-tauri/src/discord_page_chromium.rs starts this and puts its
// window into Wabi's). Nothing of ours runs in the page and nothing is read from it: no preload, no script, no
// command. What goes out is what any browser shows: that it is up, its title, and where somebody pressed a link.
// Lines of JSON come in on stdin and go out on stdout. When stdin ends, Wabi is gone or done with it, and so is this.
const { app, BrowserWindow, Menu, clipboard, dialog } = require('electron');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, extname, join } = require('node:path');

const { folder, downloads, start, version } = JSON.parse(process.argv.at(-1));
app.setVersion(version);
app.setPath('userData', folder);
app.setPath('downloads', downloads);
Menu.setApplicationMenu(null);

const say = (news) => process.stdout.write(`${JSON.stringify(news)}\n`);
const isDiscord = (url) => URL.canParse(url) && new URL(url).origin === 'https://discord.com';

const WORDS = {
	en: { allow: 'Allow', no: 'Not now', audio: 'Discord wants to use your microphone.', video: 'Discord wants to use your camera.', cut: 'Cut', copy: 'Copy', paste: 'Paste', all: 'Select all', link: 'Copy link', image: 'Copy picture', save: 'Save picture' },
	es: { allow: 'Permitir', no: 'Ahora no', audio: 'Discord quiere usar tu micrófono.', video: 'Discord quiere usar tu cámara.', cut: 'Cortar', copy: 'Copiar', paste: 'Pegar', all: 'Seleccionar todo', link: 'Copiar enlace', image: 'Copiar imagen', save: 'Guardar imagen' },
	th: { allow: 'อนุญาต', no: 'ยังไม่ใช่ตอนนี้', audio: 'Discord ขอใช้ไมโครโฟนของคุณ', video: 'Discord ขอใช้กล้องของคุณ', cut: 'ตัด', copy: 'คัดลอก', paste: 'วาง', all: 'เลือกทั้งหมด', link: 'คัดลอกลิงก์', image: 'คัดลอกรูป', save: 'บันทึกรูป' }
};
const words = () => WORDS[app.getLocale().slice(0, 2)] ?? WORDS.en;

// What the person said yes to, kept beside the sign-in.
const kept = join(folder, 'allowed.json');
const allowed = new Set(existsSync(kept) ? JSON.parse(readFileSync(kept, 'utf8')) : []);
function allow(what) {
	allowed.add(what);
	writeFileSync(kept, JSON.stringify([...allowed]));
}
/** Chromium asks for these only after a press, or they show nothing and take nothing. */
const FREE = ['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'speaker-selection'];

async function mayUse(window, what, details) {
	if (FREE.includes(what)) return true;
	if (what === 'notifications') {
		allow(what);
		return true;
	}
	if (what !== 'media') return false;
	for (const kind of details.mediaTypes ?? []) {
		if (allowed.has(kind)) continue;
		const { response } = await dialog.showMessageBox(window, { message: words()[kind], buttons: [words().allow, words().no], defaultId: 0, cancelId: 1 });
		if (response !== 0) return false;
		allow(kind);
	}
	return true;
}

function freeName(name) {
	const clean = basename(name.replaceAll('\\', '/')).replace(/^\.+/, '') || 'download';
	const end = extname(clean), stem = clean.slice(0, clean.length - end.length);
	for (let n = 0; ; n++) {
		const path = join(downloads, n ? `${stem} (${n})${end}` : clean);
		if (!existsSync(path)) return path;
	}
}

app.whenReady().then(() => {
	const window = new BrowserWindow({
		show: false, width: 1000, height: 700, frame: false, hasShadow: false, roundedCorners: false, skipTaskbar: true, fullscreenable: false, backgroundColor: '#1c1c1f',
		webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false, spellcheck: false }
	});
	const page = window.webContents;
	const { session } = page;

	session.setPermissionCheckHandler((_, what, origin) => isDiscord(origin) && (FREE.includes(what) || what === 'media' || allowed.has(what)));
	session.setPermissionRequestHandler((asking, what, answer, details) => {
		if (!isDiscord(details.requestingUrl ?? asking.getURL())) return answer(false);
		mayUse(window, what, details).then(answer, () => answer(false));
	});
	const coming = new Set();
	session.on('will-download', (_, item) => {
		let path = freeName(item.getFilename());
		while (coming.has(path)) path = freeName(`${Date.now()} ${item.getFilename()}`);
		coming.add(path);
		item.setSavePath(path);
		item.once('done', () => coming.delete(path));
	});

	// Where a link goes is decided in one place, in discord_page.rs.
	page.setWindowOpenHandler(({ url }) => {
		say({ link: url });
		return { action: 'deny' };
	});
	const stay = (event) => {
		if (isDiscord(event.url)) return;
		event.preventDefault();
		say({ link: event.url });
	};
	page.on('will-navigate', stay);
	page.on('will-redirect', (event) => event.isMainFrame && stay(event));

	page.on('did-navigate', () => say({ up: true }));
	page.on('did-fail-load', (_, code, why, url, main) => { if (main && code !== -3) say({ trouble: 'line' }); });
	page.on('render-process-gone', () => say({ trouble: 'stopped' }));
	page.on('page-title-updated', (_, title) => say({ title }));
	page.on('before-mouse-event', (_, mouse) => { if (mouse.type === 'mouseDown') say({ pressed: true }); });
	page.on('enter-html-full-screen', () => say({ full: true }));
	page.on('leave-html-full-screen', () => say({ full: false }));
	window.on('focus', () => say({ keys: true }));
	window.on('blur', () => say({ keys: false }));

	page.on('context-menu', (_, at) => {
		const word = words(), can = at.editFlags;
		const items = [
			at.isEditable && { label: word.cut, role: 'cut', enabled: can.canCut },
			(at.isEditable || at.selectionText) && { label: word.copy, role: 'copy', enabled: can.canCopy },
			at.isEditable && { label: word.paste, role: 'paste', enabled: can.canPaste },
			at.isEditable && { label: word.all, role: 'selectAll' },
			at.linkURL && { label: word.link, click: () => clipboard.writeText(at.linkURL) },
			at.mediaType === 'image' && { label: word.image, click: () => page.copyImageAt(at.x, at.y) },
			at.mediaType === 'image' && { label: word.save, click: () => page.downloadURL(at.srcURL) }
		].filter(Boolean);
		if (items.length) Menu.buildFromTemplate(items).popup({ window });
	});

	const orders = {
		show: () => window.showInactive(),
		hide: () => window.hide(),
		go: (url) => page.loadURL(url),
		download: (url) => page.downloadURL(url),
		zoom: (factor) => page.setZoomFactor(factor)
	};
	let rest = '';
	process.stdin.setEncoding('utf8').on('data', (text) => {
		const lines = (rest + text).split('\n');
		rest = lines.pop();
		for (const line of lines) for (const [order, value] of Object.entries(JSON.parse(line))) orders[order]?.(value);
	});
	process.stdin.on('end', () => app.exit(0));

	say({ window: window.getNativeWindowHandle().readUInt32LE(0) });
	page.loadURL(start).catch(() => {});
});
app.on('window-all-closed', () => app.exit(0));
