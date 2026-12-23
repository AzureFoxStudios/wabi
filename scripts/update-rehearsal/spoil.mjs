// Damage done on purpose to a stopped copy before the new version opens it, to
// see whether the comparison says so. `rehearse.mjs --only update --data full
// --spoil NAME` has to end with findings; `spoil-all.mjs` runs every one.
import { chmod, readFile, readdir, rm, writeFile } from 'node:fs/promises';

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
const segments = async (home, room, kind = 'channel') => (await readdir(`${home}/data/wabidb/streams/${kind}/${room}`, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.wseg')).map(entry => `${entry.parentPath}/${entry.name}`);
const file = world => world.files.pdf.url.split('/').pop();

export const SPOILERS = {
	'old-message': async (home, world) => { await database(home, 'delete from messages where key = (select key from messages where channel_id = ? order by key limit 1)', world.rooms.long); return 'the oldest message of the long room, which no screen shows'; },
	'message': async (home, world) => { for (const table of ['messages', 'message_versions']) await database(home, `delete from ${table} where message_id = ?`, world.messages.place.id); return 'one message with a place'; },
	'membership': async (home, world) => { await database(home, 'delete from channel_members where user_id = ? and key = (select key from channel_members where user_id = ? limit 1)', world.people.member_25.id, world.people.member_25.id); return 'one membership'; },
	'album-item': async home => { await snapshot(home, 'album_items', entries => entries.pop()); return 'one album item'; },
	'reaction': async home => { await snapshot(home, 'reactions', entries => entries.pop()); return 'one reaction'; },
	'wiki-text': async home => { await snapshot(home, 'wiki_pages', entries => { const before = Buffer.from('Never at noon').toString('hex'); const entry = entries.find(({ value }) => value.includes(before)); entry.value = entry.value.replace(before, Buffer.from('Ever, at noon').toString('hex')); }); return 'a few words of a wiki page'; },
	'forum-vote': async home => { await snapshot(home, 'forum_posts', entries => entries.pop()); return 'one forum post'; },
	'forum-log': async (home, world) => { const [path] = await segments(home, world.rooms.forum, 'other'); const bytes = await readFile(path); bytes[bytes.length >> 1] ^= 1; await writeFile(path, bytes); return 'one bit in the log of the forum, so that its votes cannot be counted again'; },
	'private-line': async (home, world) => { for (const table of ['messages', 'message_versions']) await database(home, `delete from ${table} where message_id = ?`, world.far.dm_readable[20]); return 'a line far back in a private chat'; },
	'far-pin': async (home, world) => { await database(home, 'delete from messages where message_id = ?', world.far.long[8]); return 'a pinned message far back in the long room'; },
	'one-device': async (home, world) => { await json(home, 'web_push.json', value => { delete value.subscriptions[world.ids.devices[0]]; }); return 'one phone of a person who has two devices'; },
	'recovery-code': async home => { await snapshot(home, 'recovery_codes_v1', entries => entries.pop()); return 'one recovery code'; },
	'open-again': async (home, world) => { const name = world.files.withdrawn.url.split('/').pop(); await snapshot(home, 'upload_revocations', entries => { const hex = Buffer.from(name).toString('hex'); const at = entries.findIndex(({ key, value }) => key.includes(hex) || value.includes(hex)); if (at < 0) throw new Error('nothing was spoiled'); entries.splice(at, 1); }); await json(home, 'upload_registry.json', value => { value.revoked = value.revoked.filter(entry => entry !== name); }); return 'that a file was withdrawn'; },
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
	'blob': async home => { for (const name of await readdir(`${home}/data/blobs`, { recursive: true, withFileTypes: true })) if (name.isFile()) await rm(`${name.parentPath}/${name.name}`); return 'the file kept by its fingerprint'; },
	'log-byte': async (home, world) => { const [path] = await segments(home, world.rooms.long); const bytes = await readFile(path); bytes[bytes.length >> 1] ^= 1; await writeFile(path, bytes); return 'one bit in the log of the long room, which no screen shows'; },
	'author': async (home, world) => { await database(home, 'update messages set author_user_id = ? where message_id = ?', world.people.member_30.id, world.messages.question.id); return 'who wrote one message, in the column the server searches by'; },
	'old-text': async (home, world) => { await database(home, "update messages set record = cast(replace(hex(record), hex('made-up'), hex('MADE-UP')) as blob) where key = (select key from messages where channel_id = ? order by key limit 1)", world.rooms.long); return 'the text of the oldest message'; },
	'extra-bot-key': async home => { await json(home, 'bots.json', value => { value['made-up extra'] = { made: 'up' }; }); return 'something nobody put into the list of bots'; },
	'timeout-end': async home => { const path = `${home}/data/blacklist.txt`; const text = await readFile(path, 'utf8'); await writeFile(path, text.replace(/\d(?=\D*$)/, digit => String((Number(digit) + 1) % 10))); return 'the end of a timeout'; },
	'open-key-file': async home => { await chmod(`${home}/data/wabidb/root_key`, 0o644); return 'the root key, readable for everybody on the machine'; },
	'voice-rule': async (home, world) => { await json(home, 'voice_policies.json', value => { value.channels[world.rooms.voice_muted].entryMode = 'open'; }); return 'a muted voice room, opened'; }
};

/** Damage to what only the new version stores, done after it was used (use-new.mjs). `base` is the data from before the update. */
export const SPOILERS_AFTER = {
	'voter': async home => { await snapshot(home, 'forum_votes', entries => entries.pop()); return 'who gave one vote'; },
	'vote-count': async (home, world, base) => { const old = JSON.parse(await readFile(`${base}/data/wabidb/projections/snapshot.json`)).indexes.find(([name]) => name === 'forum_posts')[1]; const hex = Buffer.from(world.ids.votePosts[1]).toString('hex'); const before = old.find(({ key }) => key.endsWith(hex)); await snapshot(home, 'forum_posts', entries => { entries.find(({ key }) => key === before.key).value = before.value; }); return 'one score, as the old version had counted it'; },
	'album-order': async (home, world, base) => { const old = JSON.parse(await readFile(`${base}/data/wabidb/projections/snapshot.json`)).indexes.find(([name]) => name === 'album_items')[1]; const hex = Buffer.from(world.ids.items[1]).toString('hex'); const before = old.find(({ key }) => key.endsWith(hex)); await snapshot(home, 'album_items', entries => { entries.find(({ key }) => key === before.key).value = before.value; }); return 'the place of one picture in an arranged album'; },
	'closed-file': async (home, world) => { const name = world.files.use_once.url.split('/').pop(), hex = Buffer.from(name).toString('hex'); await snapshot(home, 'upload_revocations', entries => { const at = entries.findIndex(({ key, value }) => key.includes(hex) || value.includes(hex)); if (at < 0) throw new Error('nothing was spoiled'); entries.splice(at, 1); }); await json(home, 'upload_registry.json', value => { value.revoked = value.revoked.filter(entry => entry !== name); }); return 'that the file of a deleted message is closed'; },
	'still-used-file': async (home, world) => { await rm(`${home}/uploads/${world.files.use_album.url.split('/').pop()}`); return 'a file whose message is gone and whose album still shows it'; },
	'erased-later': async home => { await rm(`${home}/data/upload_closings.json`); return 'which closed file still has to be erased'; },
	'erase-log': async home => { await writeFile(`${home}/data/erased_message_files.jsonl`, ''); return 'the list of erased files'; },
	'erase-switch': async home => { await json(home, 'admin_policies.json', value => { delete value.erase_deleted_message_files; }); return "the owner's switch to erase files"; }
};

/** Damage to who owns the server, done before the update (owner.mjs). */
export const SPOILERS_OWNER = {
	'code-lost': async home => { await snapshot(home, 'recovery_codes_v1', entries => { const at = entries.findIndex(({ value }) => Buffer.from(value, 'hex').length > 1); entries.splice(at < 0 ? 0 : at, 1); }); return 'one unused recovery code'; },
	'other-owner': async (home, world) => { await snapshot(home, 'server_meta', entries => { const entry = entries.find(({ key }) => Buffer.from(key, 'hex').toString().includes('owner')); const [from, to] = [world.second, world.first].map(id => Buffer.from(String(id)).toString('hex')); if (!entry?.value.includes(from)) throw new Error(`nothing was spoiled: ${JSON.stringify(entry)}`); entry.value = entry.value.replace(from, to); }); return 'who owns the server'; }
};
