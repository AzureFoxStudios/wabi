// Discord's own page in Chromium, for Wabi on Linux (src-tauri/src/discord_page_chromium.rs starts this and puts its
// window into Wabi's). Nothing of ours runs in the page and nothing is read from it: no preload, no script, no
// command. What goes out is what any browser shows: that it is up, its title, and where somebody pressed a link.
// Lines of JSON come in on stdin and go out on stdout. When stdin ends, Wabi is gone or done with it, and so is this.
const { app, BrowserWindow, Menu, clipboard, desktopCapturer, screen } = require('electron');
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
function keep() {
	try {
		writeFileSync(kept, JSON.stringify([...allowed]));
	} catch (why) {
		// A full disk, or a file that only lets itself be read. Without the file it asks once more; an old yes never stays in it.
		say({ unkept: String(why.code ?? why) });
		try { rmSync(kept, { force: true }); } catch { /* as it was */ }
	}
	tellAllowed();
}
function allow(what) {
	allowed.add(what);
	keep();
}
const tellAllowed = () => say({ allowed: allowed.has('audio') || allowed.has('video') });
/** They take nothing from the person. */
const FREE = ['clipboard-sanitized-write', 'fullscreen'];
/** Which speakers there are is told with the microphones, as in any browser. */
const isFree = (what) => FREE.includes(what) || mayPaste(what) || (what === 'speaker-selection' && allowed.has('audio'));
/** The clipboard is read for Discord's own "Paste", so only right after somebody pressed the mouse there. Ctrl+V needs
 * no permission. Chromium itself would let the page read it at any time once it may. */
let touched = -Infinity;
/** The last press of the mouse, or Enter. Other keys are writing. */
let pressed = -Infinity;
const since = (time) => performance.now() - time;
/** One window, or one way out of Discord, for one press. */
let spent = -Infinity;
function mayLeave(within = 10_000) {
	if (pressed <= spent || since(pressed) > within) return false;
	spent = performance.now();
	return true;
}
const mayPaste = (what) => what === 'clipboard-read' && since(touched) < 3000;

/**
 * One question for each device, however often Discord asks while it is open: it asks several times when somebody joins
 * a call. And never as a dialog that belongs to the window: Electron takes the presses away from a window under a
 * dialog, and one that lies behind Wabi is never answered. "Not now" holds until the next press in Discord.
 */
const asking = new Map();
const saidNo = new Map();
function ask(kind) {
	if (saidNo.get(kind) > pressed) return Promise.resolve(false);
	if (!asking.has(kind)) {
		const links = [words().allow, words().no].map((word, at) => `<a href="https://pick.invalid/${at}">${word}</a>`);
		const question = choose(`<p>${words()[kind]}</p>${links.join('')}`, { width: 420, height: 136, useContentSize: true, title: 'Discord', resizable: false, minimizable: false }).then((at) => {
			// Nobody waits for it any more, so it says nothing about the next one.
			if (asking.get(kind) !== question) return false;
			asking.delete(kind);
			if (at === 0) allow(kind);
			else saidNo.set(kind, performance.now());
			return at === 0;
		});
		asking.set(kind, question);
	}
	return asking.get(kind);
}
/** Whoever asked is gone, or the person takes everything back: no question stays on the screen. */
function dropQuestions() {
	asking.clear();
	saidNo.clear();
	for (const picker of pickers) picker.destroy();
}

async function mayUse(what, details) {
	if (isFree(what)) return true;
	if (what === 'notifications') {
		allow(what);
		return true;
	}
	if (what !== 'media' || !details.mediaTypes?.length || details.mediaTypes.some((kind) => kind !== 'audio' && kind !== 'video')) return false;
	for (const kind of details.mediaTypes) if (!allowed.has(kind) && !(await ask(kind))) return false;
	return true;
}

/** A page of our own with links, above everything. Pressing one is the answer, by its number, so it needs no script.
 * It can come up under a hand that is writing or pressing something else: no link has the keyboard until somebody goes
 * there with Tab, and the first moment counts for nothing. */
let files = 0;
const pickers = new Set();
function choose(links, look) {
	const file = join(folder, `pick-${++files}.html`);
	writeFileSync(file, readFileSync(join(__dirname, 'pick.html'), 'utf8').replace('<!-- links -->', () => links), { mode: 0o600 });
	// It comes up on the screen where the person is, and goes with them to another workspace.
	const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
	const picker = new BrowserWindow({ ...look, x: Math.round(x + (width - look.width) / 2), y: Math.round(y + (height - look.height) / 2), alwaysOnTop: true, autoHideMenuBar: true, backgroundColor: '#161a1d', webPreferences: { sandbox: true, javascript: false } });
	pickers.add(picker);
	picker.setVisibleOnAllWorkspaces(true);
	picker.on('page-title-updated', (event) => event.preventDefault());
	let up;
	const isUp = () => { up ??= performance.now(); };
	picker.webContents.once('did-finish-load', isUp);
	return new Promise((done) => {
		picker.webContents.on('will-navigate', (event) => {
			event.preventDefault();
			isUp();
			if (since(up) < 700) return;
			done(Number(new URL(event.url).pathname.slice(1)));
			picker.close();
		});
		picker.webContents.on('before-input-event', (_, key) => {
			if (key.type === 'keyDown' && key.key === 'Escape' && since(up) > 700) picker.close();
		});
		picker.on('closed', () => {
			pickers.delete(picker);
			rmSync(file, { force: true });
			done(undefined);
		});
		// A press in that first moment breaks off the loading, but the page is there.
		picker.loadFile(file).catch((why) => why.code === 'ERR_ABORTED' || picker.isDestroyed() || picker.close());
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
	const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false, spellcheck: false };
	// The desktop never gets to draw the frame, because Wabi takes the window in before anybody sees it. Without one,
	// Chromium would leave an empty edge of 10 pixels for a shadow of its own.
	const window = new BrowserWindow({
		show: false, width: 1000, height: 700, frame: true, skipTaskbar: true, fullscreenable: false, backgroundColor: '#1c1c1f',
		webPreferences
	});
	const page = window.webContents;
	const { session } = page;

	// The names of microphones and cameras come with the yes. Chromium asks for them with an address; when Discord
	// only wants to know whether it may ask, there is none.
	const mayKnow = (details) => !details.securityOrigin || allowed.has(details.mediaType);
	session.setPermissionCheckHandler((_, what, origin, details) => isDiscord(origin) && (isFree(what) || (what === 'media' ? mayKnow(details) : allowed.has(what))) || what === 'fullscreen');
	session.setPermissionRequestHandler((_, what, answer, details) => {
		// A video from somewhere else may fill the screen, as in any browser. That is all a frame gets.
		if (what === 'fullscreen') return answer(true);
		if (!isDiscord(details.requestingUrl)) return answer(false);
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
		if (!picking) endPage();
	});
	/** Never a number that isn't a process of the page's: 0, when it is gone already, would mean a whole group. */
	function endPage() {
		const ids = new Set();
		let frames = [];
		try { frames = page.mainFrame.framesInSubtree; } catch { /* gone already */ }
		for (const frame of frames) try { ids.add(frame.osProcessId); } catch { /* gone already */ }
		for (const id of ids) {
			try {
				if (id > 0) process.kill(id, 'SIGKILL');
			} catch { /* gone already */ }
		}
	}
	let picking = false, choosing = false;
	session.setDisplayMediaRequestHandler((request, answer) => {
		picking = true;
		if (!isDiscord(request.securityOrigin) || choosing) return answer({});
		choosing = true;
		pickSource().then((video) => answer(video ? { video } : {}), () => answer({})).finally(() => { choosing = false; });
	});
	const coming = new Set();
	/** What we fetch ourselves, because somebody pressed it. */
	const wanted = new Set();
	const fetchFile = (url) => {
		wanted.add(url);
		page.downloadURL(url);
	};
	session.on('will-download', (event, item) => {
		// A slow line may take its time between the press and the file.
		if (!wanted.delete(item.getURLChain()[0]) && since(pressed) > 30_000) {
			event.preventDefault();
			return say({ refused: 'a file nobody asked for' });
		}
		let path = freeName(item.getFilename());
		while (coming.has(path)) path = freeName(`${Date.now()} ${item.getFilename()}`);
		coming.add(path);
		item.setSavePath(path);
		item.once('done', (_, how) => {
			coming.delete(path);
			if (how !== 'cancelled') say({ file: { name: basename(path), whole: how === 'completed' } });
		});
	});

	// Where a link goes is decided in one place, in discord_page.rs.
	const stay = (event, within) => {
		if (isDiscord(event.url)) return;
		event.preventDefault();
		if (mayLeave(within)) say({ link: event.url });
	};
	function watch(contents) {
		contents.setWindowOpenHandler(({ url }) => {
			if (!mayLeave()) return { action: 'deny' };
			if (contents === page && isDiscord(url) && new URL(url).pathname === '/popout') {
				return { action: 'allow', overrideBrowserWindowOptions: { title: 'Discord', autoHideMenuBar: true, backgroundColor: '#1c1c1f', webPreferences } };
			}
			say({ link: url });
			return { action: 'deny' };
		});
		contents.on('will-navigate', (event) => stay(event));
		contents.on('will-redirect', (event) => event.isMainFrame && stay(event, 30_000));
		contents.on('before-mouse-event', (_, mouse) => {
			if (mouse.type !== 'mouseDown' && mouse.type !== 'mouseUp') return;
			touched = performance.now();
			if (mouse.type !== 'mouseDown') return;
			pressed = touched;
			if (contents === page) say({ pressed: true });
		});
		contents.on('before-input-event', (_, key) => {
			if (key.type === 'keyDown' && !key.isAutoRepeat && key.key === 'Enter') pressed = performance.now();
		});
	}
	watch(page);
	// "Pop out" in a call: a window of its own that Discord fills, with the same rules. It goes when the page behind it does.
	const popped = new Set();
	page.on('did-create-window', (child) => {
		popped.add(child);
		child.on('closed', () => popped.delete(child));
		watch(child.webContents);
	});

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
		for (const child of popped) child.destroy();
		dropQuestions();
		say({ up: true });
	});
	page.on('did-fail-load', (_, code, why, url, main) => { if (main && code !== -3) say({ trouble: 'line' }); });
	page.on('render-process-gone', () => say({ trouble: 'stopped' }));
	page.on('page-title-updated', (_, title) => say({ title }));
	// In a call Discord would rather not load again. Electron asks nobody then, it just wouldn't.
	page.on('will-prevent-unload', (event) => event.preventDefault());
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
			at.mediaType === 'image' && { label: word.save, click: () => fetchFile(at.srcURL) }
		].filter(Boolean);
		if (items.length) Menu.buildFromTemplate(items).popup({ window });
	});

	const orders = {
		show: () => window.showInactive(),
		hide: () => window.hide(),
		go: (url) => page.loadURL(url),
		download: fetchFile,
		drop: (what) => drop(page, what).catch(() => {}),
		zoom: (factor) => page.setZoomFactor(factor),
		// Discord loads again, because what it holds already would stay open.
		forget: () => {
			allowed.delete('audio');
			allowed.delete('video');
			dropQuestions();
			keep();
			page.reload();
		}
	};
	let rest = '';
	process.stdin.setEncoding('utf8').on('data', (text) => {
		const lines = (rest + text).split('\n');
		rest = lines.pop();
		for (const line of lines) for (const [order, value] of Object.entries(JSON.parse(line))) orders[order]?.(value);
	});
	process.stdin.on('end', () => app.exit(0));

	say({ window: window.getNativeWindowHandle().readUInt32LE(0) });
	tellAllowed();
	page.loadURL(start).catch(() => {});
});
// A server may ask who somebody is by their personal certificate. Electron would hand over the first one it finds.
app.on('select-client-certificate', (event, _page, _url, _list, answer) => {
	event.preventDefault();
	answer();
});
app.on('window-all-closed', () => app.exit(0));
