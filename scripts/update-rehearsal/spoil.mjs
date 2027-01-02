// Damage done on purpose to a stopped copy before the new version opens it, to
// see whether the comparison says so. `rehearse.mjs --only update --data full
// --spoil NAME` has to end with findings; `spoil-all.mjs` runs every one.
import { chmod, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { changeDatabase as database, changeMessage, changeRows as table, rowsOf } from './stored.mjs';

/** Damage that is none would be noticed by nobody, or by chance. */
const isSpoiled = changed => { if (!changed) throw new Error('nothing was spoiled'); };
const json = async (home, name, change) => {
	const path = `${home}/data/${name}`, value = JSON.parse(await readFile(path)), before = JSON.stringify(value);
	change(value);
	isSpoiled(JSON.stringify(value) !== before);
	await writeFile(path, JSON.stringify(value));
};
const segments = async (home, room, kind = 'channel') => (await readdir(`${home}/data/wabidb/streams/${kind}/${room}`, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.wseg')).map(entry => `${entry.parentPath}/${entry.name}`);
const file = world => world.files.pdf.url.split('/').pop();
// Beside the codes the table has one row that only says that it is in use; the server writes that one again.
const isCode = ({ key }) => Buffer.from(key, 'hex').toString().startsWith('code:');
/** Takes out the first of these entries. */
const takeOut = (entries, wanted) => { const at = entries.findIndex(wanted); isSpoiled(at >= 0); entries.splice(at, 1); };

/** Damage to the log, and to what lies beside the database. */
export const SPOILERS = {
	'forum-log': async (home, world) => { const [path] = await segments(home, world.rooms.forum, 'other'); const bytes = await readFile(path); bytes[bytes.length >> 1] ^= 1; await writeFile(path, bytes); return 'one bit in the log of the forum, so that its votes cannot be counted again'; },
	'one-device': async (home, world) => { await json(home, 'web_push.json', value => { delete value.subscriptions[world.ids.devices[0]]; }); return 'one phone of a person who has two devices'; },
	'report': async home => { await json(home, 'server_center.json', value => { value.reports[0].staffComments = []; }); return 'the comments of one report'; },
	'gate': async (home, world) => { await json(home, 'server_center.json', value => { delete value.channelMinRoles[world.rooms.mods_only]; }); return 'the gate of a staff room'; },
	'setting': async home => { await json(home, 'admin_policies.json', value => { delete value.guest_default_media; }); return 'one owner setting'; },
	'retention': async (home, world) => { await json(home, 'channel_retention.json', value => { value.channels[world.rooms.week] = '30d'; value.epochs[world.rooms.week].at(-1).label = '30d'; }); return 'how long one room keeps its messages'; },
	'deleted-chat': async home => { await json(home, 'conversation_hidden.json', value => { delete value.channels[Object.keys(value.channels)[0]]; }); return 'who deleted one private chat'; },
	'encrypted-room': async home => { await json(home, 'e2ee_state.json', value => { Object.values(value.rooms)[0].enabled = false; }); return 'that one private chat is encrypted'; },
	'push': async home => { await json(home, 'web_push.json', value => { for (const key of Object.keys(value)) if (Array.isArray(value[key])) value[key] = []; else if (value[key] && typeof value[key] === 'object') value[key] = {}; }); return 'the phones that get notifications'; },
	'note': async home => { await json(home, 'conversation_notes.json', value => { value.notes.pop(); }); return 'one shared note'; },
	'bot-log': async home => { const path = `${home}/data/bot_audit.jsonl`; const lines = (await readFile(path, 'utf8')).trim().split('\n'); isSpoiled(lines.length > 2); await writeFile(path, `${lines.slice(0, -2).join('\n')}\n`); return 'the last two lines of the bot log'; },
	'upload': async (home, world) => { await rm(`${home}/uploads/${file(world)}`); return 'one uploaded file'; },
	'upload-byte': async (home, world) => { const path = `${home}/uploads/${file(world)}`; const bytes = await readFile(path); bytes[9] ^= 1; await writeFile(path, bytes); return 'one bit of an uploaded file'; },
	'face': async (home, world) => { await rm(`${home}/uploads/${world.ids.face_member_03.split('/').pop()}`); return 'one profile picture'; },
	'blob': async home => { const files = (await readdir(`${home}/data/blobs`, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()); isSpoiled(files.length); for (const name of files) await rm(`${name.parentPath}/${name.name}`); return 'the file kept by its fingerprint'; },
	'log-byte': async (home, world) => { const [path] = await segments(home, world.rooms.long); const bytes = await readFile(path); bytes[bytes.length >> 1] ^= 1; await writeFile(path, bytes); return 'one bit in the log of the long room, which no screen shows'; },
	'extra-bot-key': async home => { await json(home, 'bots.json', value => { value['made-up extra'] = { made: 'up' }; }); return 'something nobody put into the list of bots'; },
	'timeout-end': async home => { const path = `${home}/data/blacklist.txt`; const text = await readFile(path, 'utf8'), later = text.replace(/\d(?=\D*$)/, digit => String((Number(digit) + 1) % 10)); isSpoiled(later !== text); await writeFile(path, later); return 'the end of a timeout'; },
	'open-key-file': async home => { await chmod(`${home}/data/wabidb/root_key`, 0o644); return 'the root key, readable for everybody on the machine'; },
	'voice-rule': async (home, world) => { await json(home, 'voice_policies.json', value => { value.channels[world.rooms.voice_muted].entryMode = 'open'; }); return 'a muted voice room, opened'; }
};

/** Of these: damage to the log itself. */
export const TO_THE_LOG = ['forum-log', 'log-byte'];

/** Damage to the tables that the old version saved. Its log has every change, so the move puts this right. Done after the move, nothing does. */
export const SPOILERS_TABLES = {
	'old-message': async (home, world) => { changeMessage(home, { room: world.rooms.long }); return 'the oldest message of the long room, which no screen shows'; },
	'message': async (home, world) => { changeMessage(home, { id: world.messages.place.id, bothRows: true }); return 'one message with a place'; },
	'membership': async (home, world) => { await database(home, 'delete from channel_members where user_id = ? and key = (select key from channel_members where user_id = ? limit 1)', world.people.member_25.id, world.people.member_25.id); return 'one membership'; },
	'album-item': async home => { await table(home, 'album_items', entries => entries.pop()); return 'one album item'; },
	'reaction': async home => { await table(home, 'reactions', entries => entries.pop()); return 'one reaction'; },
	'wiki-text': async home => { await table(home, 'wiki_pages', entries => { const before = Buffer.from('Never at noon').toString('hex'); const entry = entries.find(({ value }) => value.includes(before)); entry.value = entry.value.replace(before, Buffer.from('Ever, at noon').toString('hex')); }); return 'a few words of a wiki page'; },
	'forum-vote': async home => { await table(home, 'forum_posts', entries => entries.pop()); return 'one forum post'; },
	'private-line': async (home, world) => { changeMessage(home, { id: world.far.dm_readable[20], bothRows: true }); return 'a line far back in a private chat'; },
	'far-pin': async (home, world) => { changeMessage(home, { id: world.far.long[8] }); return 'a pinned message far back in the long room'; },
	'recovery-code': async home => { await table(home, 'recovery_codes_v1', entries => takeOut(entries, isCode)); return 'one recovery code'; },
	'no-owner': async home => { await table(home, 'server_meta', entries => takeOut(entries, ({ key }) => Buffer.from(key, 'hex').toString() === 'owner')); return 'that somebody owns the server'; },
	'room-again': async (home, world) => { await database(home, 'insert into channels (key, record) select cast(? as blob), cast(replace(cast(record as text), key, ?) as blob) from channels where key = cast(? as blob)', world.rooms.deleted, world.rooms.deleted, world.rooms.lobby); return 'that a room was deleted'; },
	'mute': async home => { await table(home, 'mutes', entries => entries.pop()); return 'one staff mute'; },
	'badge': async home => { await table(home, 'user_badges', entries => entries.pop()); return 'one badge'; },
	'author': async (home, world) => { changeMessage(home, { id: world.messages.question.id }, { author: world.people.member_30.id }); return 'who wrote one message, in the column the server searches by'; },
	'open-again': async (home, world) => { const name = world.files.withdrawn.url.split('/').pop(); await table(home, 'upload_revocations', entries => { const hex = Buffer.from(name).toString('hex'); const at = entries.findIndex(({ key, value }) => key.includes(hex) || value.includes(hex)); isSpoiled(at >= 0); entries.splice(at, 1); }); await json(home, 'upload_registry.json', value => { value.revoked = value.revoked.filter(entry => entry !== name); }); return 'that a file was withdrawn'; },
	'old-text': async (home, world) => { changeMessage(home, { room: world.rooms.long }, { text: ['made-up', 'MADE-UP'] }); return 'the text of one of the oldest messages'; }
};

/** Of these: damage to one of the two tables in which versions before kept each message. The other one puts it right. Not another text: the one in `messages` counts. */
export const IN_ONE_OF_TWO = ['old-message', 'far-pin', 'author'];

/** Damage to what the new version stored, done after it was used (use-new.mjs). `base` is the data from before the update. */
export const SPOILERS_AFTER = {
	'voter': async home => { await table(home, 'forum_votes', entries => entries.pop()); return 'who gave one vote'; },
	'vote-count': async (home, world, base) => { const old = await rowsOf(base, 'forum_posts'), hexes = world.ids.votePosts.map(id => Buffer.from(id).toString('hex')); await table(home, 'forum_posts', entries => { const other = ({ key, value }) => hexes.some(hex => key.endsWith(hex)) && old.some(before => before.key === key && before.value !== value); const now = entries.find(other); isSpoiled(now); now.value = old.find(({ key }) => key === now.key).value; }); return 'one score, as it was before the update'; },
	'album-order': async (home, world, base) => { const old = await rowsOf(base, 'album_items'); const hex = Buffer.from(world.ids.items[1]).toString('hex'); const before = old.find(({ key }) => key.endsWith(hex)); await table(home, 'album_items', entries => { entries.find(({ key }) => key === before.key).value = before.value; }); return 'the place of one picture in an arranged album'; },
	'closed-file': async (home, world) => { const name = world.files.use_once.url.split('/').pop(), hex = Buffer.from(name).toString('hex'); await table(home, 'upload_revocations', entries => { const at = entries.findIndex(({ key, value }) => key.includes(hex) || value.includes(hex)); isSpoiled(at >= 0); entries.splice(at, 1); }); await json(home, 'upload_registry.json', value => { value.revoked = value.revoked.filter(entry => entry !== name); }); return 'that the file of a deleted message is closed'; },
	'still-used-file': async (home, world) => { await rm(`${home}/uploads/${world.files.use_album.url.split('/').pop()}`); return 'a file whose message is gone and whose album still shows it'; },
	'erased-later': async home => { await rm(`${home}/data/upload_closings.json`); return 'which closed file still has to be erased'; },
	'erase-log': async home => { const path = `${home}/data/erased_message_files.jsonl`; isSpoiled((await readFile(path)).length); await writeFile(path, ''); return 'the list of erased files'; },
	'erase-switch': async home => { await json(home, 'admin_policies.json', value => { delete value.erase_deleted_message_files; }); return "the owner's switch to erase files"; }
};

/** The same about who owns the server (owner.mjs). */
export const SPOILERS_OWNER = {
	'code-lost': async (home, world) => { await table(home, 'recovery_codes_v1', entries => takeOut(entries, entry => { if (!isCode(entry)) return false; const { userId, consumed } = JSON.parse(Buffer.from(entry.value, 'hex')); return userId === Number(world.second) && !consumed; })); return 'one unused recovery code'; },
	'other-owner': async (home, world) => { await table(home, 'server_meta', entries => { const entry = entries.find(({ key }) => Buffer.from(key, 'hex').toString().includes('owner')); const [from, to] = [world.second, world.first].map(id => Buffer.from(String(id)).toString('hex')); if (!entry?.value.includes(from)) throw new Error(`nothing was spoiled: ${JSON.stringify(entry)}`); entry.value = entry.value.replace(from, to); }); return 'who owns the server'; }
};
