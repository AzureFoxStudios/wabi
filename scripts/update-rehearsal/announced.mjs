// Differences that are expected, each with the document that says so. A
// difference no rule here covers is a finding. Keep the rules narrow: name the
// door, the place in the answer, and where it can be told the new value.
// Before the next update, empty `update`, `back` and `restore`, run, and fill
// them again from the documents. These are for the new form of the messages and
// of three small files in the database (docs/architecture/STORAGE_FORMAT.md):
// nobody may notice anything of it but the one line that staff get.

/** A rule by door and place; `now`/`was` are what the values must look like. */
const rule = (text, doc, door, where, { now, was } = {}) => ({ text, doc, applies: entry => door.test(entry.door) && where.test(entry.where) && (!now || now(entry.now)) && (!was || was(entry.was)) });
const something = value => value !== undefined, nothing = value => value === undefined;

/** Clocks, memory, network counters, and lists the server gives in no fixed order (their entries are compared one by one all the same). */
const bySelf = [
	rule('the time of the answer', 'none needed', /./, /^body\.(observedAt|timestamp|serverNowMicros|nowMicros|asOfMicros|sinceMicros|countingSince|extra\.health\.sampledAt|serverNow|nowMillis)$/, { now: something, was: something }),
	rule('memory, processor and network counters', 'none needed', /^\/api\/admin\/(network-health|runtime-guardrails|stats)$/, /^body\.(<id>|processMemoryBytes|processCpuPercent|sampleSeconds|httpRequestsTotal|activeSockets|interfaces\.|uptimeSeconds|guardrails\.(cpu|memory|uptimeSeconds)|extra\.health\.)/),
	rule('every run of the server has a name of its own', 'none needed', /^(live$|\/api\/messages\/)/, /^(init\.knowsRepeats|body\.knows_repeats)$/, { now: something, was: something }),
	rule('a list without a fixed order; every entry is compared by itself', 'none needed', /^\/api\/(admin\/(uploads|stats)|server-center\/storage|bot\/(list|ais))/, /\(in this order\)$/),
	rule('every copy lies in a folder of its own', 'none needed', /^\/api\/server-center\/storage$/, /^body\.folder$/, { now: something, was: something }),
	rule('a computer with coding sessions counts as connected for a while after it was heard', 'none needed', /^\/api\/projects\/<room>\/workroom$/, /^body\.computers\.#\.connected$/, { was: value => value === true, now: value => value === false })
];
/** What only NEW answers: there is nothing of it before, and after going back. */
const isNew = (text, doc, door, where) => [rule(text, doc, door, where, { was: nothing, now: something }), rule(text, doc, door, where, { was: something, now: nothing })];
/** The same in both directions. */
const update = [...bySelf, rule('the version it says it is', 'docs/deployment/BUILD_IDENTITY.md', /^\/api\/public\/build-info$/, /^body\.sourceRevision$/),
	...isNew('staff read who deleted channels', 'docs/architecture/overview.md, "Deleting a room"', /^\/api\/admin\/stats$/, /^body\.extra\.auditCoverage\.2$/),
	// From the update before, for whoever skips that one.
	...isNew('the storage page names files that are lost', 'docs/deployment/BACKUP_AND_RECOVERY.md', /^\/api\/server-center\/storage$/, /^body\.(files\.#\.(lost|unfinished)|folder|hiddenLostFiles)$/)];
const back = [...update, rule('an older version does not know the line about deleted channels, and shows less of it', 'docs/architecture/overview.md, "Deleting a room"', /^\/api\/admin\/stats$/, /^body\.recentAudit\.#\.(createdAt|deleted|details)$/, { now: value => value === undefined || value === null || value === 'Recorded an administration change' })];

export const announced = { bySelf, update, back, restore: [...bySelf, rule('the restore signed the guests out, so nobody is online yet', 'docs/deployment/BACKUP_AND_RECOVERY.md, restore', /^\/api\/admin\/stats$/, /^body\.(overview\.onlineUsers|statusDistribution\.)/)] };

/** Rows of the database that may differ, as `table gone|changed|added`, to the number. */
const back_ = { 'deleted_rooms gone': { count: 1, text: 'an older version keeps no list of deleted rooms' } };
export const announcedRows = { update: {}, back: back_, used: {
	...back_,
	// What stillWorks() in rehearse.mjs writes.
	'forum_votes added': { count: 1, text: 'somebody voted' }, 'forum_posts changed': { count: 1, text: 'somebody voted' },
	'messages added': { count: 4, text: 'people wrote' }, 'forum_posts added': { count: 1, text: 'people wrote' }, 'wiki_pages added': { count: 1, text: 'people wrote' },
	'project_tasks added': { count: 1, text: 'people wrote' }, 'project_task_history added': { count: 1, text: 'people wrote' }, 'auth_revocations_v1 added': { count: 1, text: 'a sign-in was renewed' }
}, restore: { 'auth_revocations_v1 changed': { count: 1, text: 'the restore signs everybody out' } } };

/** Side files that may differ, as a pattern of the line stored.mjs writes. */
export const announcedFiles = { update: [], used: [{ line: /^bot_audit\.jsonl has more lines$/ }], restore: [{ line: /^jwt_secret lost or changed a line$/ }] };
