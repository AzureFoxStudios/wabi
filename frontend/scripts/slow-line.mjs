// The line of one person, as bad as a check wants it: slow, long, lossy or dead. It stands between their page and
// everything else and hands on every byte in its turn, no faster than such a line would: what goes to the server and
// back, and in a direct call the packets from browser to browser.
import dgram from 'node:dgram';
import net from 'node:net';

const PIECE = 1400; // about one packet, so that a big file does not go past a small word in one go
const WAITING = 32 * 1024; // then the sender is held up, as by a real line that is full
const HEADERS = 28; // what each packet of a direct call carries besides, as on a real line

/** One direction: everything that goes this way shares the line, in the order it came. */
function way(line, name) {
	const waiting = [], flying = [];
	let free = 0, sending = false, landing = null, standing = 0, dice = 1;
	const land = () => {
		landing = null;
		while (flying.length && flying[0].at <= performance.now()) flying.shift().arrive();
		if (flying.length) landing = setTimeout(land, Math.max(0, flying[0].at - performance.now()));
	};
	const send = () => {
		if (sending || line.dead || !waiting.length) return;
		sending = true;
		const one = waiting[0], began = performance.now();
		free = Math.max(free, began - 4) + (line[name] ? one.bytes * 8 / line[name] : 0); // a timer comes a little late: that is made up for
		const sent = () => {
			sending = false;
			if (line.dead) return; // it goes out again when the line is back
			waiting.shift();
			standing -= one.bytes;
			flying.push({ arrive: one.arrive, at: Math.max(flying.at(-1)?.at ?? 0, performance.now() + line.delay) });
			landing ??= setTimeout(land, line.delay);
			one.left?.();
			send();
		};
		if (free > began) setTimeout(sent, free - began); else sent();
	};
	const put = (bytes, arrive, left) => { waiting.push({ bytes, arrive, left }); standing += bytes; send(); };
	return {
		put, send,
		/** A packet that nobody sends again: it can be lost, and it is when too much stands in line before it. */
		packet: (bytes, arrive) => {
			dice = dice * 16807 % 2147483647;
			if (!line.dead && dice / 21474836.47 >= line.loss && !(line[name] && standing * 8 / line[name] > line.queue)) put(bytes, arrive);
		}
	};
}

/**
 * `up` and `down`: kbit/s from this person and to them (0: no limit), `delay`: ms each way, `dead`: nothing gets
 * through and neither side is told. For the packets of a direct call also `loss`: so many of 100 are lost, and
 * `queue`: ms of them that may stand in line. `change` takes the same names while the line is in use.
 */
export async function slowLine(target, first = {}) {
	const line = { up: 0, down: 0, delay: 0, dead: false, loss: 0, queue: 2000, ...first };
	const { hostname, port } = new URL(target);
	const ways = { up: way(line, 'up'), down: way(line, 'down') };
	const sockets = new Set(), open = new Set(), left = new WeakSet();
	const pass = (from, to, through) => {
		let held = 0;
		from.on('data', (data) => {
			for (let start = 0; start < data.length; start += PIECE) {
				const piece = data.subarray(start, start + PIECE);
				held += piece.length;
				through.put(piece.length, () => { if (to.writable) to.write(piece); }, () => {
					held -= piece.length;
					if (held < WAITING / 2) from.resume();
				});
			}
			if (held >= WAITING) from.pause();
		});
		from.on('close', () => { if (!left.has(from)) through.put(0, () => to.destroy()); });
		from.on('error', () => {});
	};
	const between = net.createServer({ allowHalfOpen: false }, (person) => {
		const server = net.connect(Number(port), hostname);
		open.add(person);
		person.once('close', () => open.delete(person));
		for (const socket of [person, server]) {
			socket.setNoDelay(true);
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
		}
		pass(person, server, ways.up);
		pass(server, person, ways.down);
	});
	await new Promise((resolve) => between.listen(0, '127.0.0.1', resolve));

	const doors = new Map();
	let stopped = false, network = 0, straight = true;
	/** An address of this person gets a door where the others find it, one of somebody else a door where this person finds
	 *  it. What comes in at one goes over the line and out at the one that stands for whoever sent it. */
	function door(whose, at) {
		const here = network, name = `${here} ${whose} ${at.address}:${at.port}`, kept = doors.get(name);
		if (kept) return kept;
		const socket = dgram.createSocket('udp4'), [through, beyond] = whose === 'mine' ? [ways.down, 'theirs'] : [ways.up, 'mine'];
		socket.on('message', async (data, from) => {
			if (here !== network) return;
			const out = await door(beyond, from);
			if (out) through.packet(data.length + HEADERS, () => { if (!stopped) out.send(data, at.port, at.address, () => {}); });
		});
		const open = new Promise((resolve) => {
			socket.on('error', () => resolve(null)); // an address of another machine, as a STUN or TURN server names one
			socket.bind(0, at.address, () => resolve(socket));
		});
		doors.set(name, open);
		return open;
	}
	return {
		origin: `http://127.0.0.1:${between.address().port}`,
		change(next) { Object.assign(line, next); ways.up.send(); ways.down.send(); },
		/** This person is in another network all at once: their page loses every connection, and neither the server nor the others
		 *  hear anything of it. `reached: false`: there nobody gets through to them straight, as in the phone network. */
		elsewhere({ reached = true } = {}) {
			for (const person of open) { left.add(person); person.destroy(); }
			network++; straight = reached;
		},
		/** The address in an ICE candidate, exchanged for its door. Only UDP on this machine goes through: '' for any other. */
		async candidate(whose, text) {
			const words = text.split(' ');
			if (!straight || words[2]?.toLowerCase() !== 'udp' || !net.isIPv4(words[4])) return '';
			const socket = await door(whose, { address: words[4], port: Number(words[5]) });
			if (!socket) return '';
			words[5] = socket.address().port;
			return words.join(' ');
		},
		async stop() {
			stopped = true;
			for (const open of doors.values()) (await open)?.close();
			await new Promise((resolve) => { between.close(resolve); for (const socket of sockets) socket.destroy(); });
		}
	};
}
