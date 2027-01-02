// Proves that the rehearsal would notice a loss: spoils a copy in every way
// spoil.mjs knows, opens it with the new version, and wants the comparison to
// say so each time. What an old version with a log had saved in tables is also in that
// log, so there the new version has to put it right, and the comparison has to notice
// the same damage after the move. Needs data from an earlier `rehearse.mjs --keep FOLDER`.
//
//   node scripts/update-rehearsal/spoil-all.mjs --old OLD --new NEW --keep FOLDER [--spoil one,two]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { announced, announcedFiles, announcedRows } from './announced.mjs';
import { differences, grouped, named } from './compare.mjs';
import { notAsPutIn } from './expect.mjs';
import { moveTo } from './fill.mjs';
import { useNewVersion } from './use-new.mjs';
import { aboutTheMove, argument, copyHome, killAll, start, stop, throwAway, TrialFailed, twoPrograms, workFolder } from './server.mjs';
import { rehearseOwner } from './owner.mjs';
import { IN_ONE_OF_TWO, SPOILERS, SPOILERS_AFTER, SPOILERS_OWNER, SPOILERS_TABLES, TO_THE_LOG } from './spoil.mjs';
import { filesDifferences, inOneFile, rowsFromTheLog, rowsWrittenBy, storedDifferences } from './stored.mjs';
import { look } from './view.mjs';
import { load } from './world.mjs';

const [older, newer] = await twoPrograms('Usage: node scripts/update-rehearsal/spoil-all.mjs --old OLD --new NEW --keep FOLDER');
assert.ok(argument('--keep'), 'needs --keep FOLDER with the data of an earlier rehearsal');
const base = join(argument('--keep'), 'base-full'), root = await workFolder('wabi-spoiled-'), world = await load(base);
const viewers = ['owner', 'moderator', 'member_01', 'member_03', 'member_25', 'nobody'], hasALog = !inOneFile(base);
const whole = await rowsWrittenBy(older, base);
/** Everything up to the damage has to work. Otherwise a server would get the credit for noticing what nobody did. */
const prepared = async steps => { try { return await steps(); } catch (error) { throw new TrialFailed(error.message, { cause: error }); } };
/** What everybody sees and what is stored. The damage may be such that nothing can be read from the log any more: that is told as well. `moved`: it is done to the new version's database. */
const picture = async (program, name, spoil, moved) => {
	const { home, what } = await prepared(async () => {
		const home = await copyHome(base, join(root, name));
		if (moved) await stop(await start(program, home));
		return { home, what: await spoil?.(home, world) };
	});
	const log = program === newer && !inOneFile(home) ? await rowsFromTheLog(program, home).then(rows => storedDifferences(whole, rows), error => ({ 'the log': { refused: [error.message] } })) : {};
	const server = await start(program, home);
	const seen = await look(moveTo(world, server), server, { viewers }), move = await aboutTheMove(server);
	await stop(server);
	const rows = storedDifferences(whole, await rowsWrittenBy(program, home)), files = await filesDifferences(base, home);
	await throwAway(home);
	return { what, seen, rows, files, log, move };
};
const before = await picture(older, 'before');
const compare = after => {
	const screens = grouped(named(differences(before.seen, after.seen), world).filter(entry => !announced.update.some(rule => rule.applies(entry, world)))).map(group => `${group.door} ${group.where}`);
	const meant = announcedRows.update;
	const told = (rows, rules) => Object.entries(rows).flatMap(([table, sorts]) => Object.entries(sorts).filter(([how, list]) => list.length && list.length !== rules[`${table} ${how}`]?.count).map(([how, list]) => `${list.length} ${table} ${how}`));
	return { screens: [...screens, ...notAsPutIn(world, after.seen)], rows: told(after.rows, meant), files: after.files.filter(line => !announcedFiles.update.some(({ line: known }) => known.test(line))), log: told(after.log, {}), move: after.move };
};
const clean = compare(await picture(newer, 'clean'));
assert.deepEqual(clean, { screens: [], rows: [], files: [], log: [], move: '' }, 'without damage nothing may be reported');
console.log('without damage: nothing is reported');
const wanted = argument('--spoil')?.split(','), chosen = kinds => Object.entries(kinds).filter(([name]) => !wanted || wanted.includes(name));
let bad = 0;
/** `repaired`: the new version has to put it right, instead of the comparison having to notice it. */
function tell(name, told, repaired = false) {
	const missing = told.screens.length || told.rows.length || told.files.length || told.log.length, good = repaired ? !missing && !told.refused : told.refused || missing || told.move;
	if (!good) bad++;
	const verdict = repaired ? (good ? 'repaired    ' : 'NOT REPAIRED') : good ? 'noticed     ' : 'NOT NOTICED ', says = told.move && ` The server says: ${told.move.replace(/^.*?: .*?: /, '').slice(0, 260)}`;
	console.log(`${verdict} ${name} (${told.what}): ${told.refused ? `the server or the reader refuses: ${told.refused}` : `on screens: ${told.screens.slice(0, 3).join('; ') || 'nothing'}; in the database: ${told.rows.join(', ') || 'nothing'}; beside it: ${told.files.slice(0, 2).join('; ') || 'nothing'}; from the log: ${told.log.slice(0, 2).join(', ') || 'nothing'}.${says || ''}`}`);
}
const refused = (what, error) => ({ what, screens: [], rows: [], files: [], log: [], refused: error.message.slice(0, 160) });
/** An error after the damage is what it did. One from before, or a server that never answers, is a fault of this trial. */
function failed(name, what, error, repaired) {
	if (!(error instanceof TrialFailed)) return tell(name, refused(what, error), repaired);
	bad++;
	console.log(`NOT TRIED    ${name}: ${error.message}`);
}
const tryOut = async (name, spoil, repaired, moved) => { try { const after = await picture(newer, name, spoil, moved); tell(name, { ...compare(after), what: after.what }, repaired); } catch (error) { failed(name, name, error, repaired); } };
// One at a time: every copy keeps the address of the first. To be quicker, start this program several times, each with a network of its own (README.md).
for (const [name, spoil] of chosen(SPOILERS)) if (hasALog || !TO_THE_LOG.includes(name)) await tryOut(name, spoil);
for (const [name, spoil] of chosen(SPOILERS_TABLES)) { await tryOut(name, spoil, hasALog || IN_ONE_OF_TWO.includes(name)); await tryOut(name, spoil, false, true); }

// What the new version stored: used, stopped, damaged, and started again.
const later = chosen(SPOILERS_AFTER);
if (later.length) {
	const used = await copyHome(base, join(root, 'used'));
	const server = await start(newer, used), since = await useNewVersion(moveTo(world, server), server);
	await stop(server);
	const again = async (name, spoil) => {
		const { home, what } = await prepared(async () => { const home = await copyHome(used, join(root, `later-${name}`)); return { home, what: await spoil?.(home, since, base) }; });
		const files = await filesDifferences(used, home), rows = storedDifferences(await rowsWrittenBy(newer, used), await rowsWrittenBy(newer, home));
		const server_ = await start(newer, home), seen = await look(moveTo(since, server_), server_, { viewers });
		await stop(server_); await throwAway(home);
		return { what, seen, files, rows };
	};
	const untouched = await again('untouched');
	const against = after => ({ screens: [...grouped(named(differences(untouched.seen, after.seen), since).filter(entry => !announced.bySelf.some(rule => rule.applies(entry, since)))).map(group => `${group.door} ${group.where}`), ...notAsPutIn(since, after.seen)], files: after.files, rows: Object.entries(after.rows).flatMap(([table, sorts]) => Object.entries(sorts).filter(([, list]) => list.length).map(([how, list]) => `${list.length} ${table} ${how}`)), log: [] });
	assert.deepEqual(against(untouched), { screens: [], files: [], rows: [], log: [] }, 'without damage nothing may be reported');
	for (const [name, spoil] of later) {
		try { const after = await again(name, spoil); tell(name, { ...against(after), what: after.what }); } catch (error) { failed(name, name, error); }
	}
}
for (const [name, spoil] of chosen(SPOILERS_OWNER)) for (const moved of [false, true]) {
	const folder = join(root, `owner-${name}-${moved}`), report = { findings: [] };
	let what = name, isDone = false;
	const spoilIt = (home, made) => prepared(async () => { what = await spoil(home, made); isDone = true; return what; });
	await mkdir(folder);
	try { await rehearseOwner({ root: folder, older, newer, report, moved, say: () => {}, spoil: spoilIt }); tell(name, { what, screens: report.findings.map(({ line }) => line), rows: [], files: [], log: [], move: report.move }, hasALog && !moved); } catch (error) { failed(name, what, isDone ? error : new TrialFailed(error.message, { cause: error }), hasALog && !moved); }
	killAll(); // A check that failed leaves its server running.
}
if (bad) { console.error(`${bad} times damage was neither noticed nor put right, or not done at all`); process.exitCode = 1; }
await throwAway(root);
