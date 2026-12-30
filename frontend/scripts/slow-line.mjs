// The line between one person and the server, as bad as a check wants it: slow, long or dead. It stands
// in between and hands on every byte in its turn, no faster than such a line would.
import net from 'node:net';

const PIECE = 1400; // about one packet, so that a big file does not go past a small word in one go
const WAITING = 32 * 1024; // then the sender is held up, as by a real line that is full

/** One direction: everything that goes this way shares the line, in the order it came. */
function way(line, name) {
	const waiting = [], flying = [];
	let free = 0, sending = false, landing = null;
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
			flying.push({ arrive: one.arrive, at: Math.max(flying.at(-1)?.at ?? 0, performance.now() + line.delay) });
			landing ??= setTimeout(land, line.delay);
			one.left?.();
			send();
		};
		if (free > began) setTimeout(sent, free - began); else sent();
	};
	return { put: (bytes, arrive, left) => { waiting.push({ bytes, arrive, left }); send(); }, send };
}

/**
 * `up` and `down`: kbit/s from this person and to them (0: no limit), `delay`: ms each way, `dead`: nothing gets
 * through and neither side is told. `change` takes the same names while the line is in use.
 */
export async function slowLine(target, first = {}) {
	const line = { up: 0, down: 0, delay: 0, dead: false, ...first };
	const { hostname, port } = new URL(target);
	const ways = { up: way(line, 'up'), down: way(line, 'down') };
	const sockets = new Set();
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
		from.on('close', () => through.put(0, () => to.destroy()));
		from.on('error', () => {});
	};
	const between = net.createServer({ allowHalfOpen: false }, (person) => {
		const server = net.connect(Number(port), hostname);
		for (const socket of [person, server]) {
			socket.setNoDelay(true);
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
		}
		pass(person, server, ways.up);
		pass(server, person, ways.down);
	});
	await new Promise((resolve) => between.listen(0, '127.0.0.1', resolve));
	return {
		origin: `http://127.0.0.1:${between.address().port}`,
		change(next) { Object.assign(line, next); ways.up.send(); ways.down.send(); },
		stop: () => new Promise((resolve) => { between.close(resolve); for (const socket of sockets) socket.destroy(); })
	};
}
