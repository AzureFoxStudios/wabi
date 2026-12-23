// Differences that are expected, each with the document that says so. A
// difference no rule here covers is a finding. Keep the rules narrow: name the
// door, the place in the answer, and where it can be told the new value.
// Before the next update, empty `update`, `back` and `restore`, run, and fill
// them again from the documents: these are the differences of f66c6aa -> 2115491.

/** A rule by door and place; `now`/`was` are what the values must look like. */
const rule = (text, doc, door, where, { now, was, who, room } = {}) => ({
	text, doc, applies: (entry, world) => door.test(entry.door) && where.test(entry.where) && (!now || now(entry.now)) && (!was || was(entry.was)) && (!who || who.test(entry.who)) && (!room || room(world.rooms).some(id => entry.realDoor.includes(id) || entry.path.some(step => step.includes(id)) || JSON.stringify(entry.now ?? entry.was ?? '').includes(id)))
});
const nothing = value => value === undefined;
const something = value => value !== undefined;

/** Clocks, memory, network counters, and lists the server gives in no fixed order (their entries are compared one by one all the same). */
const bySelf = [
	rule('the time of the answer', 'none needed', /./, /^body\.(observedAt|timestamp|serverNowMicros|countingSince|extra\.health\.sampledAt|serverNow)$/, { now: something, was: something }),
	rule('memory, processor and network counters', 'none needed', /^\/api\/admin\/(network-health|runtime-guardrails|stats)$/, /^body\.(<id>|processMemoryBytes|processCpuPercent|sampleSeconds|httpRequestsTotal|activeSockets|interfaces\.|uptimeSeconds|guardrails\.(cpu|memory|uptimeSeconds)|extra\.health\.)/),
	rule('a list without a fixed order; every entry is compared by itself', 'none needed', /^\/api\/(admin\/(uploads|stats)|server-center\/storage)/, /\(in this order\)$/)
];

const NEW_DOORS = /^\/api\/(admin\/(server-rules|users\/name-clashes)|bot\/(may-answer|member-ai\/|sponsors)|channels\/(ai-states|<room>\/ai-accounts)|conversation-bot-workspace\/|file-offers\/me|server-center\/members\/|admin\/policies\/(channel_deletion|account_names|guest_access_opening|bot_wake|member_ai_placement|ai_conversation_limits|bot_surface_limits|safety_rules_for_admins|call_helper_machines|report_handling|reference_desk_visibility|upload_links)$|voice-policy\/<room>\/restrictions\/)/;
const update = [
	...bySelf,
	rule('the version it says it is', 'docs/deployment/BUILD_IDENTITY.md', /^\/api\/public\/build-info$/, /^body\.sourceRevision$/),
	rule('one more thing in an answer that is otherwise the same', 'docs/PROJECT_STATUS.md, bullets of 22 and 23 December', /^\/api\/(addons\/tailcat\/status|messages\/<room>|projects\/<room>\/(members|runs|workers)|server-center\/(reception|reports)|albums\/|channels)/, /\.(keysUnreadable|author_is_bot|aiPaused|usableByYou|viewerMayMove|ownerSetupPending|moderatorsMayHandle|added_by|needsOwner|youMayHandleReports)$/, { was: nothing }),
	rule('settings that nothing obeys say so', 'docs/PROJECT_STATUS.md, small gaps, third round', /^\/api\/admin\/policies\/(runtime_tuning|(up|down)load_limits|community_node_)/, /^body\.(note|takesEffect)$/, { was: nothing }),
	rule('the Lore role settings go to the owner and admins only', 'docs/PROJECT_STATUS.md, who hears that a room or role changed', /^live$/, /^(init\.roleDefinitions\.#|role-definitions-updated\.(defaultPolicy|roles\.#))(\.capabilities)?$/, { now: nothing, who: /^(moderator|member|guest)/ }),
	rule('a timeout counts in every community room, so also on the Assistant page of a project', 'docs/PROJECT_STATUS.md, mutes and timeouts', /^\/api\/projects\/<room>\/(runs|workers)$/, /./, { who: /^member_05$/ }),
	{ text: 'a door that only the new version has', doc: 'docs/audits/authz-routes.json', applies: entry => NEW_DOORS.test(entry.door) }
];

/** The same difference seen from the other side: what the update adds, going back takes away. */
const mirrored = ({ text, doc, applies }) => ({ text: `going back takes away: ${text}`, doc, applies: (entry, world) => applies({ ...entry, was: entry.now, now: entry.was }, world) });
const back = [
	...bySelf, ...update.slice(bySelf.length).map(mirrored),
	rule('somebody who deleted a DM sees it again', 'docs/deployment/BACKUP_AND_RECOVERY.md, choices about private chats', /./, /./, { who: /^member_05$/, room: rooms => [rooms.dm_staff] }),
	rule('somebody who deleted a DM sees it again', 'docs/deployment/BACKUP_AND_RECOVERY.md, choices about private chats', /^live$/, /^rooms\.dm_staff\./, { who: /^member_05$/ }),
	rule('somebody who deleted a DM sees it again', 'docs/deployment/BACKUP_AND_RECOVERY.md, choices about private chats', /^(live|\/api\/channels)$/, /channels\.\(how many\)$/, { who: /^member_05$/, now: many => many === 27 }),
	{ text: 'the old version does not show the picture added to an album since', doc: 'docs/deployment/BACKUP_AND_RECOVERY.md, version compatibility', applies: (entry, world) => {
		const item = world.fresh?.item?.id;
		return Boolean(item) && /^\/api\/albums/.test(entry.door) && ((entry.was === 4 && entry.now === 3) || entry.path.some(step => step.includes(item)) || (/\(in this order\)$/.test(entry.where) && String(entry.was).split(' ').filter(id => id !== item).join(' ') === entry.now));
	} },
	rule('every uploaded file opens for anyone who has its address', 'docs/deployment/BACKUP_AND_RECOVERY.md, how uploaded files open', /^file /, /^(status|body)$/, { who: /^(member_08|bot_off|nobody)$/, was: value => value === 401 || value === 'Sign in to open this file' }),
	rule('anybody can read the Reference Desk without signing in', 'docs/deployment/BACKUP_AND_RECOVERY.md, who handles reports', /^\/api\/public\/frontend-app-metadata$/, /^body\.desk/, { who: /^(member_08|bot_off|nobody)$/, was: nothing })
];

export const announced = { bySelf, update, back, usedMeanwhile: [], restore: [...bySelf, rule('the restore signed the guests out, so nobody is online yet', 'docs/deployment/BACKUP_AND_RECOVERY.md, restore', /^\/api\/admin\/stats$/, /^body\.(overview\.onlineUsers|statusDistribution\.)/)] };

/** Rows of the database that may differ after the update, as `table gone|changed|added`. */
export const announcedRows = { update: {} };
