// What the checks about reading back share: the rows a view draws, what it holds, the pages it asks
// for (held back, refused or let through), and a peer that writes over a live connection.
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { waitForState } from './office-state-wait.mjs';

/** `box` is the selector of the part that scrolls. */
export function historyOf(page, box = '.messages') {
	/** The rows drawn: id, words, and where they stand; `begins` is the first line of the message itself, below the name. */
	const rows = () => page.evaluate((box) => {
		const found = document.querySelector(box);
		const top = found.getBoundingClientRect().top;
		const firstLine = (row) => {
			const texts = document.createTreeWalker(row.querySelector('.message-body') ?? row, NodeFilter.SHOW_TEXT);
			while (texts.nextNode()) if (texts.currentNode.data.trim() && !texts.currentNode.parentElement.closest('.message-header')) {
				const line = document.createRange();
				line.selectNodeContents(texts.currentNode);
				return line.getClientRects()[0]?.top ?? NaN;
			}
			return NaN;
		};
		return [...found.querySelectorAll('[data-message-id]')].map((row) => {
			const box = row.getBoundingClientRect();
			return { id: row.dataset.messageId, top: box.top - top, bottom: box.bottom - top, begins: firstLine(row) - top, words: row.innerText };
		});
	}, box);
	const inView = async () => {
		const height = await page.evaluate((box) => document.querySelector(box).clientHeight, box);
		return (await rows()).filter((row) => row.top >= 0 && row.top < height);
	};
	return {
		rows, inView,
		scrollBy: (by) => page.evaluate(({ box, by }) => new Promise((done) => {
			document.querySelector(box).scrollTop += by;
			requestAnimationFrame(() => requestAnimationFrame(() => done()));
		}), { box, by }),
		scrollTo: (top) => page.evaluate(({ box, top }) => { const found = document.querySelector(box); found.scrollTop = top === 'end' ? found.scrollHeight : top; }, { box, top }),
		/** Waits until no line has moved for half a second. */
		standsStill: async () => {
			let before = JSON.stringify(await rows());
			for (let still = 0, tries = 0; still < 5; tries++) {
				assert.ok(tries < 100, 'the lines do not stop moving');
				await page.waitForTimeout(100);
				const now = JSON.stringify(await rows());
				still = now === before ? still + 1 : 0;
				before = now;
			}
		},
		/** Every message once, in the order they were said, none left out between two of them. */
		everyRowOnce: async (said, what) => {
			const drawn = (await rows()).map((row) => row.id);
			assert.equal(new Set(drawn).size, drawn.length, `${what}: nothing twice`);
			const known = drawn.filter((id) => said.includes(id));
			const from = said.indexOf(known[0]);
			assert.deepEqual(known, said.slice(from, from + known.length), `${what}: in order and without a hole`);
			return drawn;
		},
		/** The message is on screen, and stays there. */
		standsAt: async (id, what) => {
			await page.locator(`${box} [data-message-id="${id}"]`).waitFor();
			await waitForState(page, ({ box, id }) => {
				const edge = document.querySelector(box).getBoundingClientRect();
				const row = document.querySelector(`${box} [data-message-id="${id}"]`)?.getBoundingClientRect();
				return Boolean(row) && row.top >= edge.top - 2 && row.top < edge.bottom;
			}, { box, id });
			await page.waitForTimeout(700);
			assert.ok((await inView()).some((row) => row.id === id), `${what} stays on screen`);
		},
		/** What the view of this room (the one opened last), or with `room` the room itself, has in a store. */
		store: (name, room, { view = true } = {}) => page.evaluate(async ({ name, room, view }) => {
			const { runsOf } = await import('/src/lib/historyRuns.ts');
			const all = { ...(await import('/src/lib/messagePagination.ts')), ...(await import('/src/lib/messageStore.ts')) };
			const key = view ? runsOf(room).at(-1) : room;
			let value; all[name].subscribe((state) => { value = state[key]; })();
			return value === undefined ? null : value;
		}, { name, room, view }),
		loaded: (room) => waitForState(page, async (room) => {
			const { runsOf } = await import('/src/lib/historyRuns.ts');
			const { channelHistoryLoading } = await import('/src/lib/messagePagination.ts');
			let state; channelHistoryLoading.subscribe((now) => { state = now; })();
			return !runsOf(room).some((key) => state[key]);
		}, room),
		toLatest: (room) => page.evaluate(async (room) => {
			const { runsOf } = await import('/src/lib/historyRuns.ts');
			(await import('/src/lib/messagePagination.ts')).loadLatestHistory(runsOf(room).at(-1));
		}, room)
	};
}

/** Hold back, refuse or let through what the page asks for. */
export const pages = (page, how) => page.evaluate(async (how) => {
	const { getSocket } = await import('/src/lib/socketConnection.ts');
	const socket = getSocket();
	const gate = (window.__gate ??= { how: 'pass', held: [], real: socket.emit });
	gate.how = how;
	socket.emit = function (event, request, ...rest) {
		if (event !== 'load-history' || gate.how === 'pass') return gate.real.call(this, event, request, ...rest);
		if (gate.how === 'hold') gate.held.push(() => gate.real.call(this, event, request, ...rest));
		else setTimeout(() => socket.listeners('history-error').forEach((hear) => hear({ channelId: request.channelId, requestId: request.requestId, code: 'failed', error: 'made up' })), 50);
		return this;
	};
	if (how === 'pass') for (const go of gate.held.splice(0)) go();
}, how);

/** Somebody on a live connection of their own: hundreds of requests in a row would meet the server's request limit. */
export async function personOnline(origin, person, name) {
	const socket = io(origin, { transports: ['websocket'], auth: { token: person.token } });
	const heard = (event, ours = () => true) => new Promise((resolve) => {
		const hear = (answer) => { if (ours(answer)) { socket.off(event, hear); resolve(answer); } };
		socket.on(event, hear);
	});
	await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
	const ready = heard('init');
	socket.emit('join', name);
	await ready;
	let sent = 0;
	return {
		socket, heard,
		say: async (channelId, text, more = {}) => {
			const clientMessageId = `${name}-${++sent}`;
			const ours = (answer) => answer.clientMessageId === clientMessageId;
			const answer = Promise.race([heard('message-accepted', ours), heard('message-error', ours).then((refused) => { throw new Error(refused.error); })]);
			socket.emit('message', { channelId, text, type: 'text', clientMessageId, ...more });
			return (await answer).messageId;
		}
	};
}
