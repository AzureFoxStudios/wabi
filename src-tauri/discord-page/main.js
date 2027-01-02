// Discord's own page in Chromium, for Wabi on Linux (src-tauri/src/discord_page_chromium.rs starts this and puts its
// window into Wabi's). Nothing of ours runs in the page and nothing is read from it: no preload, no script, no
// command. What goes out is what any browser shows: that it is up, its title, and where somebody pressed a link.
// Lines of JSON come in on stdin and go out on stdout. When stdin ends, Wabi is gone or done with it, and so is this.
const { app, BrowserWindow, Menu, clipboard, desktopCapturer } = require('electron');
const { existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { basename, extname, join } = require('node:path');

const { folder, downloads, start } = JSON.parse(process.argv.at(-1));
// Electron puts a program's own name in front of its own. Wabi's is nobody's business there.
app.userAgentFallback = app.userAgentFallback.replace(` ${app.name}/${app.getVersion()}`, '');
app.setPath('userData', folder);
app.setPath('downloads', downloads);
Menu.setApplicationMenu(null);

const say = (news) => process.stdout.write(`${JSON.stringify(news)}\n`);
const isDiscord = (url) => URL.canParse(url) && new URL(url).origin === 'https://discord.com';

const WORDS = {
	en: { allow: 'Allow', no: 'Not now', audio: 'Discord wants to use your microphone.', video: 'Discord wants to use your camera.', cut: 'Cut', copy: 'Copy', paste: 'Paste', all: 'Select all', link: 'Copy link', image: 'Copy picture', save: 'Save picture', share: 'What do you want to share?' },
	es: { allow: 'Permitir', no: 'Ahora no', audio: 'Discord quiere usar tu micrófono.', video: 'Discord quiere usar tu cámara.', cut: 'Cortar', copy: 'Copiar', paste: 'Pegar', all: 'Seleccionar todo', link: 'Copiar enlace', image: 'Copiar imagen', save: 'Guardar imagen', share: '¿Qué quieres compartir?' },
	th: { allow: 'อนุญาต', no: 'ยังไม่ใช่ตอนนี้', audio: 'Discord ขอใช้ไมโครโฟนของคุณ', video: 'Discord ขอใช้กล้องของคุณ', cut: 'ตัด', copy: 'คัดลอก', paste: 'วาง', all: 'เลือกทั้งหมด', link: 'คัดลอกลิงก์', image: 'คัดลอกรูป', save: 'บันทึกรูป', share: 'อยากแชร์อะไร' }
};
const words = () => WORDS[app.getLocale().slice(0, 2)] ?? WORDS.en;

// What the person said yes to, kept beside the sign-in.
const kept = join(folder, 'allowed.json');
const allowed = new Set();
try {
	for (const what of JSON.parse(readFileSync(kept, 'utf8'))) allowed.add(what);
} catch {
	// Not there yet, or cut off while it was written: then it asks once more.
}
function allow(what) {
	allowed.add(what);
	writeFileSync(kept, JSON.stringify([...allowed]));
}
/** They take nothing from the person. */
const FREE = ['clipboard-sanitized-write', 'fullscreen', 'speaker-selection'];
/** The clipboard is read for Discord's own "Paste", so only right after somebody pressed something there. Chromium
 * itself would let the page read it at any time once it may. */
let touched = -Infinity;
const mayPaste = (what) => what === 'clipboard-read' && performance.now() - touched < 3000;

/**
 * One question for each device, however often Discord asks while it is open: it asks several times when somebody joins
 * a call. And never as a dialog that belongs to the window: Electron takes the presses away from a window under a
 * dialog and doesn't always give them back. People stood in a call then and couldn't leave it.
 */
const asking = new Map();
function ask(kind) {
	if (!asking.has(kind)) {
		const links = [words().allow, words().no].map((word, at) => `<a href="https://pick.invalid/${at}"${at ? '' : ' autofocus'}>${word}</a>`);
		asking.set(kind, choose(`<p>${words()[kind]}</p>${links.join('')}`, { width: 420, height: 136, useContentSize: true, title: 'Discord', resizable: false, minimizable: false }).then((at) => {
			if (at === 0) allow(kind);
			return at === 0;
		}).finally(() => asking.delete(kind)));
	}
	return asking.get(kind);
}

async function mayUse(what, details) {
	if (FREE.includes(what) || mayPaste(what)) return true;
	if (what === 'notifications') {
		allow(what);
		return true;
	}
	if (what !== 'media' || !details.mediaTypes?.length || details.mediaTypes.some((kind) => kind !== 'audio' && kind !== 'video')) return false;
	for (const kind of details.mediaTypes) if (!allowed.has(kind) && !(await ask(kind))) return false;
	return true;
}

/** A page of our own with links, above everything. Pressing one is the answer, by its number, so it needs no script. */
let files = 0;
function choose(links, look) {
	const file = join(folder, `pick-${++files}.html`);
	writeFileSync(file, readFileSync(join(__dirname, 'pick.html'), 'utf8').replace('<!-- links -->', () => links), { mode: 0o600 });
	const picker = new BrowserWindow({ ...look, alwaysOnTop: true, autoHideMenuBar: true, backgroundColor: '#161a1d', webPreferences: { sandbox: true, javascript: false } });
	picker.on('page-title-updated', (event) => event.preventDefault());
	return new Promise((done) => {
		picker.webContents.on('will-navigate', (event) => {
			event.preventDefault();
			done(Number(new URL(event.url).pathname.slice(1)));
			picker.close();
		});
		picker.webContents.on('before-input-event', (_, key) => { if (key.key === 'Escape') picker.close(); });
		picker.on('closed', () => {
			rmSync(file, { force: true });
			done(undefined);
		});
		picker.loadFile(file).catch(() => picker.isDestroyed() || picker.close());
	});
}

/** A picture of each screen and window. */
async function pickSource() {
	const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 400, height: 240 } });
	// On Wayland the desktop has asked already, and there is just the one. On X11 nobody has.
	if (!sources.length || (sources.length === 1 && process.env.XDG_SESSION_TYPE === 'wayland' && process.env.WAYLAND_DISPLAY)) return sources[0];
	const plain = (text) => text.replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`);
	const tiles = sources.map(({ name, thumbnail }, at) => `<a href="https://pick.invalid/${at}"><img alt="" src="${thumbnail.toDataURL()}"><span>${plain(name)}</span></a>`);
	return sources[await choose(tiles.join(''), { width: 760, height: 560, title: words().share })];
}

/** Files somebody let go over Discord. Wabi's window got them, because for the desktop there is only that one. */
async function drop(page, { files, x, y }) {
	const tools = page.debugger;
	tools.attach('1.3');
	try {
		const data = { items: [], files, dragOperationsMask: 1 };
		for (const type of ['dragEnter', 'dragOver', 'drop']) await tools.sendCommand('Input.dispatchDragEvent', { type, x, y, data });
	} finally {
		tools.detach();
	}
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
	// The desktop never gets to draw the frame, because Wabi takes the window in before anybody sees it. Without one,
	// Chromium would leave an empty edge of 10 pixels for a shadow of its own.
	const window = new BrowserWindow({
		show: false, width: 1000, height: 700, frame: true, skipTaskbar: true, fullscreenable: false, backgroundColor: '#1c1c1f',
		webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false, spellcheck: false }
	});
	const page = window.webContents;
	const { session } = page;

	session.setPermissionCheckHandler((_, what, origin) => isDiscord(origin) && (FREE.includes(what) || mayPaste(what) || what === 'media' || allowed.has(what)));
	session.setPermissionRequestHandler((asking, what, answer, details) => {
		if (!isDiscord(details.requestingUrl ?? asking.getURL())) return answer(false);
		if (what !== 'display-capture') {
			return mayUse(what, details).catch(() => false).then((yes) => {
				answer(yes);
				if (!yes) say({ refused: what });
			});
		}
		// Two ways to the screen ask for this, and nothing tells them apart before the yes. After it, the one that
		// browsers have goes on to our picker, still inside `answer`. Electron's own older one (`chromeMediaSource`)
		// would take the whole screen with no question at all, so that page's process is ended on the spot, before it
		// gets a picture. (`forcefullyCrashRenderer` lets it run on for ten seconds.)
		picking = false;
		answer(true);
		if (!picking) process.kill(page.getOSProcessId(), 'SIGKILL');
	});
	let picking = false, choosing = false;
	session.setDisplayMediaRequestHandler((request, answer) => {
		picking = true;
		if (!isDiscord(request.securityOrigin) || choosing) return answer({});
		choosing = true;
		pickSource().then((video) => answer(video ? { video } : {}), () => answer({})).finally(() => { choosing = false; });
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

	// A notification that is pressed makes Discord go to its room, and that is all Chromium lets anybody notice. So the
	// app hears that Discord went to another room, never to which. The first one after loading is Discord's own doing.
	let settled = false;
	page.on('did-navigate-in-page', (_, url, main) => {
		if (!main || !new URL(url).pathname.startsWith('/channels/')) return;
		if (settled) say({ moved: true });
		settled = true;
	});
	page.on('did-navigate', () => {
		settled = false;
		say({ up: true });
	});
	page.on('did-fail-load', (_, code, why, url, main) => { if (main && code !== -3) say({ trouble: 'line' }); });
	page.on('render-process-gone', () => say({ trouble: 'stopped' }));
	page.on('page-title-updated', (_, title) => say({ title }));
	page.on('before-mouse-event', (_, mouse) => {
		if (mouse.type !== 'mouseDown' && mouse.type !== 'mouseUp') return;
		touched = performance.now();
		if (mouse.type === 'mouseDown') say({ pressed: true });
	});
	page.on('before-input-event', (_, key) => { if (key.type === 'keyDown') touched = performance.now(); });
	page.on('enter-html-full-screen', () => say({ full: true }));
	page.on('leave-html-full-screen', () => say({ full: false }));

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
		drop: (what) => drop(page, what).catch(() => {}),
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
