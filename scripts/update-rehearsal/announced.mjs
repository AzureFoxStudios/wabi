// Differences that are expected, each with the document that says so. A
// difference no rule here covers is a finding. Keep the rules narrow: name the
// door, the place in the answer, and where it can be told the new value.
// Before the next update, empty `update`, `back` and `restore`, run, and fill
// them again from the documents: these are the differences of f66c6aa -> 97b0fa6.

import { voteRows } from './expect.mjs';

/** A rule by door and place; `now`/`was` are what the values must look like. */
const rule = (text, doc, door, where, { now, was, who, room, shows } = {}) => ({
	text, doc, applies: (entry, world) => (!shows || appears(entry)) && door.test(entry.door) && where.test(entry.where) && (!now || now(entry.now)) && (!was || was(entry.was)) && (!who || who.test(entry.who)) && (!room || room(world.rooms).some(id => entry.realDoor.includes(id) || entry.path.some(step => step.includes(id)) || JSON.stringify(entry.now ?? entry.was ?? '').includes(id)))
});
/** From refused to visible, and never the other way. */
const appears = ({ where, was, now }) => {
	if (where === 'status') return was === 403 && [200, 400, 404].includes(now);
	if (['Channel access denied', 'Forbidden', 'not authorized for media action', 'access denied'].includes(was)) return true;
	return was === undefined || (/\((in this order|how many)\)$/.test(where) && String(now).length >= String(was).length);
};
const nothing = value => value === undefined;
const something = value => value !== undefined;

/** Clocks, memory, network counters, and lists the server gives in no fixed order (their entries are compared one by one all the same). */
const bySelf = [
	rule('the time of the answer', 'none needed', /./, /^body\.(observedAt|timestamp|serverNowMicros|countingSince|extra\.health\.sampledAt|serverNow)$/, { now: something, was: something }),
	rule('memory, processor and network counters', 'none needed', /^\/api\/admin\/(network-health|runtime-guardrails|stats)$/, /^body\.(<id>|processMemoryBytes|processCpuPercent|sampleSeconds|httpRequestsTotal|activeSockets|interfaces\.|uptimeSeconds|guardrails\.(cpu|memory|uptimeSeconds)|extra\.health\.)/),
	rule('a list without a fixed order; every entry is compared by itself', 'none needed', /^\/api\/(admin\/(uploads|stats)|server-center\/storage|bot\/list)/, /\(in this order\)$/)
];

/** The doors only the new version has, and who may get an answer there. Anybody else has to be refused. */
const STAFF = /^(owner|admin_one|admin_two|moderator)$/, ADMINS = /^(owner|admin_one|admin_two)$/, MEMBERS = /^(owner|admin_|moderator|member_(?!08))/, SIGNED_IN = /^(owner|admin_|moderator|member_(?!08)|guest|bot_helper|bot_news)/;
const NEW_DOORS = [
	[/^\/api\/admin\/server-rules$/, ADMINS], [/^\/api\/admin\/users\/name-clashes$/, /^owner$/],
	[/^\/api\/admin\/policies\/(channel_deletion|account_names|guest_access_opening|bot_wake|member_ai_placement|ai_conversation_limits|bot_surface_limits|safety_rules_for_admins|call_helper_machines|report_handling|reference_desk_visibility|upload_links|erase_deleted_message_files)$/, ADMINS],
	[/^\/api\/admin\/recovery-codes$/, /^owner$/], [/^\/api\/bot\/list$/, /^owner$/], [/^\/api\/addons\/lore\/my-access$/, MEMBERS],
	[/^\/api\/bot\/keys-after-handover$/, /^owner$/], [/^\/api\/bot\/member-ai\/requests$/, /^owner$/], [/^\/api\/bot\/member-ai\/mine$/, MEMBERS], [/^\/api\/bot\/member-ai\/(audit|rooms|connections)(\?botUserId=<id>)?$/, /^member_01$/], [/^\/api\/bot\/may-answer$/, /^$/], [/^\/api\/bot\/sponsors$/, MEMBERS],
	[/^\/api\/channels\/(ai-states|<room>\/ai-accounts)$/, SIGNED_IN], [/^\/api\/conversation-bot-workspace\//, MEMBERS], [/^\/api\/file-offers\/me$/, MEMBERS],
	[/^\/api\/server-center\/members\/<id>\/timeouts$/, STAFF], [/^\/api\/voice-policy\/<room>\/restrictions\/<id>$/, STAFF]
];
const newDoor = entry => {
	const [, may] = NEW_DOORS.find(([door]) => door.test(entry.door)) ?? [];
	return Boolean(may) && (entry.where !== 'status' || (entry.now >= 400 && entry.now < 500) || (entry.now === 200 && may.test(entry.who)));
};
const LIKE_MISSING = {
	was: value => value === 403 || value === 'Forbidden' || value === 'Channel requires a role you have not chosen or been assigned',
	now: value => value === 404 || value === 'NotFound' || /^Channel( ch_\w+)? not found$/.test(value)
};
const update = [
	...bySelf,
	rule('the version it says it is', 'docs/deployment/BUILD_IDENTITY.md', /^\/api\/public\/build-info$/, /^body\.sourceRevision$/),
	rule('one more thing in an answer that is otherwise the same', 'docs/PROJECT_STATUS.md, bullets of 22 and 23 December', /^\/api\/(addons\/tailcat\/status|messages\/<room>|projects\/<room>\/(members|runs|workers)|server-center\/(reception|reports)|albums\/|channels)/, /\.(keysUnreadable|author_is_bot|aiPaused|usableByYou|viewerMayMove|ownerSetupPending|moderatorsMayHandle|added_by|needsOwner|youMayHandleReports|joined|noProgram)$/, { was: nothing }),
	rule('the calls that ring for you come with the sign-in; here nobody calls, so the list is empty', 'docs/architecture/CALLING_TRANSPORT_ARCHITECTURE.md', /^live$/, /^init\.ringing$/, { was: nothing, now: value => Array.isArray(value) && !value.length }),
	rule('the room list says which rooms you joined', 'docs/plans/2026-12-23-last-cards.md', /^live$/, /^init\.channels\.#\.joined$/, { was: nothing }),
	rule('an encrypted group may have an AI in it, which reads nothing there', 'docs/ENCRYPTION_STATUS.md', /^\/api\/e2ee\/channels\/<room>$/, /^body\.aiAccountUserIds$/, { was: nothing }),
	rule('the reactions come with the messages of every room', 'docs/PROJECT_STATUS.md, older messages in community rooms', /^live$/, /^rooms\.\w+\.(all|shown)\.[^.]+\.reactions$/, { was: nothing }),
	rule('a list of the pins of a room', 'docs/PROJECT_STATUS.md, older messages in community rooms', /^live$/, /^rooms\.\w+\.pins/, { was: nothing }),
	rule('a community room pages back to its first message (expect.mjs asks for all of them)', 'docs/PROJECT_STATUS.md, older messages in community rooms', /^live$/, /^rooms\.long\.all\.[^.]+$/, { was: nothing }),
	rule('a community room pages back to its first message (expect.mjs asks for all of them)', 'docs/PROJECT_STATUS.md, older messages in community rooms', /^live$/, /^rooms\.long\.(order|count)$/),
	rule('settings that nothing obeys say so', 'docs/PROJECT_STATUS.md, small gaps, third round', /^\/api\/admin\/policies\/(runtime_tuning|(up|down)load_limits|community_node_)/, /^body\.(note|takesEffect)$/, { was: nothing }),
	rule('the Lore role settings go to the owner and admins only', 'docs/PROJECT_STATUS.md, who hears that a room or role changed', /^live$/, /^(init\.roleDefinitions\.#|role-definitions-updated\.(defaultPolicy|roles\.#))(\.capabilities)?$/, { now: nothing, who: /^(moderator|member|guest)/ }),
	rule('a timeout counts in every community room, so also on the Assistant page of a project', 'docs/PROJECT_STATUS.md, mutes and timeouts', /^\/api\/projects\/<room>\/(runs|workers)$/, /./, { who: /^member_05$/, now: value => value === undefined || value === 403 || value === 'timed_out' || value === 'Forbidden' || /^You are timed out|^\d{4}-\d\d-\d\dT/.test(value) }),
	rule('a room that somebody may not see because of its role answers like one that is not there', 'docs/SECURITY-MODEL.md, hidden rooms', /^\/api\/.*<room>/, /^(status|body\.(error|type))$/, { room: R => [R.members_only, R.mods_only, R.admins_only], ...LIKE_MISSING }),
	{ text: 'an album of a private chat answers outsiders like one that is not there, so nobody can count them', doc: 'docs/audits/2026-12-24-audit-closing.md', applies: ({ realDoor, where, was, now }, { ids }) => [`/api/albums/${ids.privateAlbum}`, `/api/albums/${ids.privateAlbum}/items`].includes(realDoor) && ((where === 'status' && was === 403 && now === 404) || (where === 'body.error' && was === 'Channel access denied' && now === 'Album not found') || (where === 'body.type' && was === 'Forbidden' && now === 'NotFound')) },
	rule('a room with a role people pick for themselves is known to members only', 'docs/SECURITY-MODEL.md, hidden rooms', /^\/api\/.*<room>/, /^(status|body\.(error|type))$/, { who: /^(guest|bot_)/, room: R => [R.role_room], ...LIKE_MISSING }),
	rule('a forum post says whose votes its score holds, and which is yours', 'docs/SECURITY-MODEL.md, forum votes', /^\/api\/forum\/<room>\/threads/, /\.(ai_votes_(up|down|left_out)|unattributed_(up|down)|my_vote)$/, { was: nothing }),
	rule('votes are counted by voter (expect.mjs asks for every score, to the number)', 'docs/deployment/BACKUP_AND_RECOVERY.md, forum scores across the update', /^\/api\/forum\/<room>\/threads/, /\.votes_(up|down)$/),
	{ text: 'a door that only the new version has', doc: 'docs/audits/authz-routes.json', applies: newDoor }
];

/** The same difference seen from the other side: what the update adds, going back takes away. */
const mirrored = ({ text, doc, applies }) => ({ text: `going back takes away: ${text}`, doc, applies: (entry, world) => applies({ ...entry, was: entry.now, now: entry.was }, world) });
const back = [
	...bySelf, ...update.slice(bySelf.length).map(mirrored),
	rule('the calls that ring for you come with the sign-in only in the new version', 'docs/architecture/CALLING_TRANSPORT_ARCHITECTURE.md', /^live$/, /^init\.ringing$/, { was: value => Array.isArray(value) && !value.length, now: nothing }),
	rule('somebody who deleted a DM sees it again', 'docs/deployment/BACKUP_AND_RECOVERY.md, choices about private chats', /./, /./, { who: /^member_05$/, room: rooms => [rooms.dm_staff], shows: true }),
	rule('somebody who deleted a DM sees it again', 'docs/deployment/BACKUP_AND_RECOVERY.md, choices about private chats', /^live$/, /^rooms\.dm_staff\./, { who: /^member_05$/, shows: true }),
	{ text: 'somebody who deleted a DM sees it again', doc: 'docs/deployment/BACKUP_AND_RECOVERY.md, choices about private chats', applies: ({ door, where, who, was, now }) => /^(live|\/api\/channels)$/.test(door) && /channels\.\(how many\)$/.test(where) && who === 'member_05' && now === was + 1 },
	{ text: 'the old version does not show the pictures added to an album since (expect.mjs asks for every album)', doc: 'docs/deployment/BACKUP_AND_RECOVERY.md, version compatibility', applies: ({ door, path, where }, world) => {
		const added = Object.values(world.fresh?.albums ?? {}).flatMap(album => album.added);
		return added.length > 0 && /^\/api\/albums/.test(door) && (/item_count$|(preview_items|items)\.\((how many|in this order)\)$|preview_items\.#(\.|$)/.test(where) || path.some(step => added.some(id => step.includes(id))));
	} },
	rule('every uploaded file opens for anyone who has its address', 'docs/deployment/BACKUP_AND_RECOVERY.md, how uploaded files open', /^file /, /^(status|body)$/, { who: /^(member_08|bot_off|nobody)$/, was: value => value === 401 || value === 'Sign in to open this file' }),
	rule('anybody can read the Reference Desk without signing in', 'docs/deployment/BACKUP_AND_RECOVERY.md, who handles reports', /^\/api\/public\/frontend-app-metadata$/, /^body\.desk/, { who: /^(member_08|bot_off|nobody)$/, was: nothing })
];

/** Back before anybody used the new version: the old one shows what it did, but for the scores that were counted once more. */
const backAtOnce = [...bySelf, rule('the old version shows the newer forum scores', 'docs/deployment/BACKUP_AND_RECOVERY.md, forum scores across the update', /^\/api\/forum\/<room>\/threads/, /\.votes_(up|down)$/)];

export const announced = { bySelf, update, back, backAtOnce, usedMeanwhile: [], restore: [...bySelf, rule('the restore signed the guests out, so nobody is online yet', 'docs/deployment/BACKUP_AND_RECOVERY.md, restore', /^\/api\/admin\/stats$/, /^body\.(overview\.onlineUsers|statusDistribution\.)/)] };

/** Rows of the database that may differ, as `table gone|changed|added`. */
const VOTES = 'one vote per account: a row for each voter, and the score that held repeats';
export const announcedRows = { update: world => ({ 'forum_votes added': { count: voteRows(world).added, text: VOTES }, 'forum_posts changed': { count: voteRows(world).changed, text: VOTES } }), used: {
	'forum_votes added': { count: 1, text: 'somebody voted' }, 'forum_posts changed': { count: 1, text: 'somebody voted' },
	// What stillWorks() in rehearse.mjs writes, to the number.
	'messages added': { count: 4, text: 'people wrote' }, 'message_versions added': { count: 4, text: 'people wrote' }, 'forum_posts added': { count: 1, text: 'people wrote' }, 'wiki_pages added': { count: 1, text: 'people wrote' },
	'project_tasks added': { count: 1, text: 'people wrote' }, 'project_task_history added': { count: 1, text: 'people wrote' }, 'auth_revocations_v1 added': { count: 1, text: 'a sign-in was renewed' }
}, restore: { 'auth_revocations_v1 changed': { count: 1, text: 'the restore signs everybody out' } } };

/** Side files that may differ, as a pattern of the line stored.mjs writes. */
// `torn`: the server notes once a minute which files it has, and was killed before that; the next start notes the new ones.
export const announcedFiles = { torn: [{ line: /^seen_files\.json > seen > \d: (nothing|"voice_policies\.json") -> / }], update: [{ line: /^seen_files\.json is new$/ }], used: [{ line: /^bot_audit\.jsonl has more lines$/ }], restore: [{ line: /^jwt_secret lost or changed a line$/ }] };
