// Damage done on purpose to a stopped copy before the new version opens it, to
// see whether the comparison says so. `rehearse.mjs --only update --data full
// --spoil NAME` has to end with findings; `spoil-all.mjs` runs every one.
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';

const json = async (home, name, change) => {
	const path = `${home}/data/${name}`, value = JSON.parse(await readFile(path));
	change(value);
	await writeFile(path, JSON.stringify(value));
};
/** Takes one entry out of (or changes one in) the snapshot, as an update that forgot a record would. */
const snapshot = async (home, index, change) => json(home, 'wabidb/projections/snapshot.json', value => {
	const [, entries] = value.indexes.find(([name]) => name === index);
	change(entries);
});
const database = async (home, statement, ...values) => {
	const { DatabaseSync } = await import('node:sqlite');
	const open = new DatabaseSync(`${home}/data/wabidb/projections/read-model.sqlite3`);
	const { changes } = open.prepare(statement).run(...values);
	open.close();
	if (!changes) throw new Error('nothing was spoiled');
};
const file = world => world.files.pdf.url.split('/').pop();

export const SPOILERS = {
	'old-message': async (home, world) => { await database(home, 'delete from messages where key = (select key from messages where channel_id = ? order by key limit 1)', world.rooms.long); return 'the oldest message of the long room, which no screen shows'; },
	'message': async (home, world) => { for (const table of ['messages', 'message_versions']) await database(home, `delete from ${table} where message_id = ?`, world.messages.place.id); return 'one message with a place'; },
	'membership': async (home, world) => { await database(home, 'delete from channel_members where user_id = ? and key = (select key from channel_members where user_id = ? limit 1)', world.people.member_25.id, world.people.member_25.id); return 'one membership'; },
	'album-item': async home => { await snapshot(home, 'album_items', entries => entries.pop()); return 'one album item'; },
	'reaction': async home => { await snapshot(home, 'reactions', entries => entries.pop()); return 'one reaction'; },
	'wiki-text': async home => { await snapshot(home, 'wiki_pages', entries => { const before = Buffer.from('Never at noon').toString('hex'); const entry = entries.find(({ value }) => value.includes(before)); entry.value = entry.value.replace(before, Buffer.from('Ever, at noon').toString('hex')); }); return 'a few words of a wiki page'; },
	'forum-vote': async home => { await snapshot(home, 'forum_posts', entries => entries.pop()); return 'one forum post'; },
	'mute': async home => { await snapshot(home, 'mutes', entries => entries.pop()); return 'one staff mute'; },
	'badge': async home => { await snapshot(home, 'user_badges', entries => entries.pop()); return 'one badge'; },
	'report': async home => { await json(home, 'server_center.json', value => { value.reports[0].staffComments = []; }); return 'the comments of one report'; },
	'gate': async (home, world) => { await json(home, 'server_center.json', value => { delete value.channelMinRoles[world.rooms.mods_only]; }); return 'the gate of a staff room'; },
	'setting': async home => { await json(home, 'admin_policies.json', value => { delete value.guest_default_media; }); return 'one owner setting'; },
	'retention': async (home, world) => { await json(home, 'channel_retention.json', value => { value.channels[world.rooms.week] = '30d'; value.epochs[world.rooms.week].at(-1).label = '30d'; }); return 'how long one room keeps its messages'; },
	'push': async home => { await json(home, 'web_push.json', value => { for (const key of Object.keys(value)) if (Array.isArray(value[key])) value[key] = []; else if (value[key] && typeof value[key] === 'object') value[key] = {}; }); return 'the phones that get notifications'; },
	'note': async home => { await json(home, 'conversation_notes.json', value => { value.notes.pop(); }); return 'one shared note'; },
	'bot-log': async home => { const path = `${home}/data/bot_audit.jsonl`; const lines = (await readFile(path, 'utf8')).trim().split('\n'); await writeFile(path, `${lines.slice(0, -2).join('\n')}\n`); return 'the last two lines of the bot log'; },
	'upload': async (home, world) => { await rm(`${home}/uploads/${file(world)}`); return 'one uploaded file'; },
	'upload-byte': async (home, world) => { const path = `${home}/uploads/${file(world)}`; const bytes = await readFile(path); bytes[9] ^= 1; await writeFile(path, bytes); return 'one bit of an uploaded file'; },
	'face': async (home, world) => { await rm(`${home}/uploads/${world.ids.face_member_03.split('/').pop()}`); return 'one profile picture'; },
	'blob': async home => { for (const name of await readdir(`${home}/data/blobs`, { recursive: true, withFileTypes: true })) if (name.isFile()) await rm(`${name.parentPath}/${name.name}`); return 'the file kept by its fingerprint'; }
};
