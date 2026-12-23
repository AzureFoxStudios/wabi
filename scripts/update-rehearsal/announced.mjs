// Differences that are expected, each with the document that says so. A
// difference no rule here covers is a finding. Keep the rules narrow: name the
// door, the place in the answer, and where it can be told the new value.
// Before the next update, empty `update`, `back` and `restore`, run, and fill
// them again from the documents: these are the differences of f66c6aa -> 2115491.

/** A rule by door and place; `now`/`was` are what the values must look like. */
const rule = (text, doc, door, where, { now, was, who } = {}) => ({
	text, doc, applies: group => door.test(group.door) && where.test(group.where) && (!now || now(group.now)) && (!was || was(group.was)) && (!who || [...group.who].every(name => who.test(name)))
});
const nothing = value => value === undefined;
const something = value => value !== undefined;

/** Clocks, memory, network counters, and lists the server gives in no fixed order (their entries are compared one by one all the same). */
const bySelf = [
	rule('the time of the answer', 'none needed', /./, /^body\.(observedAt|timestamp|serverNowMicros|extra\.health\.sampledAt|serverNow)$/, { now: something, was: something }),
	rule('memory, processor and network counters', 'none needed', /^\/api\/admin\/(network-health|runtime-guardrails|stats)$/, /^body\.(<id>|processMemoryBytes|processCpuPercent|sampleSeconds|httpRequestsTotal|activeSockets|interfaces\.|uptimeSeconds|guardrails\.(cpu|memory|uptimeSeconds)|extra\.health\.)/),
	rule('a list without a fixed order; every entry is compared by itself', 'none needed', /^\/api\/(admin\/(uploads|stats)|server-center\/storage)/, /\(in this order\)$/)
];

const NEW_DOORS = /^\/api\/(admin\/(server-rules|users\/name-clashes)|bot\/(may-answer|member-ai\/|sponsors)|channels\/(ai-states|<room>\/ai-accounts)|conversation-bot-workspace\/|file-offers\/me|server-center\/members\/|voice-policy\/<room>\/restrictions\/)/;
const update = [
	...bySelf,
	rule('the version it says it is', 'docs/deployment/BUILD_IDENTITY.md', /^\/api\/public\/build-info$/, /^body\.sourceRevision$/),
	rule('one more thing in an answer that is otherwise the same', 'docs/PROJECT_STATUS.md, bullets of 22 and 23 December', /^\/api\/(addons\/tailcat\/status|messages\/<room>|projects\/<room>\/(members|runs|workers)|server-center\/(reception|reports)|albums\/|channels)/, /\.(keysUnreadable|author_is_bot|aiPaused|usableByYou|viewerMayMove|ownerSetupPending|moderatorsMayHandle|added_by|needsOwner|[a-zA-Z]*MayHandle[a-zA-Z]*)$/, { was: nothing }),
	rule('settings that nothing obeys say so', 'docs/PROJECT_STATUS.md, small gaps, third round', /^\/api\/admin\/policies\/(runtime_tuning|(up|down)load_limits|community_node_)/, /^body\.(note|takesEffect)$/, { was: nothing }),
	rule('the Lore role settings go to the owner and admins only', 'docs/PROJECT_STATUS.md, who hears that a room or role changed', /^live$/, /^(init\.roleDefinitions\.#|role-definitions-updated\.(defaultPolicy|roles\.#))(\.capabilities)?$/, { now: nothing, who: /^(moderator|member|guest)/ }),
	rule('a timeout counts in every community room, so also on the Assistant page of a project', 'docs/PROJECT_STATUS.md, mutes and timeouts', /^\/api\/projects\/<room>\/(runs|workers)$/, /./, { who: /^member_05$/ }),
	{ text: 'a door that only the new version has', doc: 'docs/audits/authz-routes.json', applies: group => NEW_DOORS.test(group.door) }
];

export const announced = { bySelf, update, back: [...bySelf], usedMeanwhile: [], restore: [...bySelf] };

/** Rows of the database that may differ after the update, as `table gone|changed|added`. */
export const announcedRows = { update: {} };
