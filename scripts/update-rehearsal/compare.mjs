// Finds every difference between two pictures. Nothing here reaches a server.

/** Lists become maps by their own id, so one lost entry is one difference and not a shifted list. */
function shape(value) {
	if (Array.isArray(value)) {
		const key = ['id', 'botUserId', 'messageId', 'message_id', 'channel_id', 'channelId', 'userId', 'user_id', 'dbUserId', 'roleName', 'filename', 'hash', 'name', 'key', 'kind', 'role'].find(word => value.length && value.every(entry => entry && typeof entry === 'object' && entry[word] !== undefined) && new Set(value.map(entry => entry[word])).size === value.length);
		if (!key) return value.map(shape);
		return { '(how many)': value.length, '(in this order)': value.map(entry => String(entry[key])).join(' '), ...Object.fromEntries(value.map(entry => [`#${entry[key]}`, shape(entry)])) };
	}
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shape(entry)]));
	return value;
}

/** Every single difference between two pictures: who, which door, where in the answer, before and after. */
export function differences(before, after) {
	const found = [];
	const walk = (path, was, now) => {
		if (Object.is(was, now)) return;
		if (was && now && typeof was === 'object' && typeof now === 'object') {
			for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) walk([...path, key], was[key], now[key]);
			return;
		}
		found.push({ path, was, now });
	};
	for (const who of new Set([...Object.keys(before), ...Object.keys(after)])) {
		const [was, now] = [before[who] ?? {}, after[who] ?? {}];
		for (const door of new Set([...Object.keys(was), ...Object.keys(now)])) {
			const from = found.length;
			walk([], shape(was[door]), shape(now[door]));
			for (const entry of found.slice(from)) Object.assign(entry, { who, door });
		}
	}
	return found;
}

/** Names every difference without the ids that are different on every server. */
export function named(list, world) {
	const names = Object.entries(world.rooms).map(([, id]) => String(id)).sort((a, b) => b.length - a.length);
	const known = new Map();
	const plain = text => {
		text = String(text);
		if (!known.has(text)) { let out = text; for (const id of names) out = out.split(encodeURIComponent(id)).join('<room>').split(id).join('<room>'); known.set(text, out); }
		return known.get(text);
	};
	return list.map(entry => ({
		...entry, realDoor: entry.door,
		door: plain(entry.door).replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{32,64}|(?<=[/=])\d+/g, '<id>'),
		where: entry.path.map(step => plain(step).replace(/^#.*/, '#').replace(/^(?=.*\d)[0-9a-zA-Z_-]{18,}$/, '<id>')).join('.')
	}));
}
/** The same difference for many people or many rooms, told once. */
export function grouped(list) {
	const groups = new Map();
	for (const entry of list) {
		const key = `${entry.door} | ${entry.where}`;
		const group = groups.get(key) ?? { door: entry.door, where: entry.where, who: new Set(), times: 0, was: entry.was, now: entry.now };
		group.who.add(entry.who); group.times++; groups.set(key, group);
	}
	return [...groups.values()];
}
