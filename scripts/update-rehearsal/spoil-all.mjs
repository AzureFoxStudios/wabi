// Proves that the rehearsal would notice a loss: spoils a copy in every way
// spoil.mjs knows, opens it with the new version, and wants the comparison to
// say so each time. Needs data from an earlier `rehearse.mjs --keep FOLDER`.
//
//   node scripts/update-rehearsal/spoil-all.mjs --old OLD --new NEW --keep FOLDER [--spoil one,two]
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { announced, announcedFiles, announcedRows } from './announced.mjs';
import { differences, grouped, named } from './compare.mjs';
import { moveTo } from './fill.mjs';
import { argument, copyHome, start, stop, throwAway, twoPrograms, workFolder } from './server.mjs';
import { SPOILERS } from './spoil.mjs';
import { filesDifferences, rowsFromTheLog, rowsWrittenBy, storedDifferences, storedRows } from './stored.mjs';
import { look } from './view.mjs';
import { load } from './world.mjs';

const [older, newer] = await twoPrograms('Usage: node scripts/update-rehearsal/spoil-all.mjs --old OLD --new NEW --keep FOLDER');
assert.ok(argument('--keep'), 'needs --keep FOLDER with the data of an earlier rehearsal');
const base = join(argument('--keep'), 'base-full'), root = await workFolder('wabi-spoiled-'), world = await load(base);
const viewers = ['owner', 'moderator', 'member_01', 'member_03', 'member_25', 'nobody'];
const picture = async (program, name, spoil) => {
	const home = await copyHome(base, join(root, name));
	const what = await spoil?.(home, world);
	const server = await start(program, home);
	const seen = await look(moveTo(world, server), server, { viewers });
	await stop(server);
	const written = await rowsWrittenBy(program, home);
	const rows = storedDifferences(await storedRows(base), written), files = await filesDifferences(base, home);
	const log = storedDifferences(written, await rowsFromTheLog(program, home));
	await throwAway(home);
	return { what, seen, rows, files, log };
};
const before = await picture(older, 'before');
const compare = after => {
	const screens = grouped(named(differences(before.seen, after.seen), world).filter(entry => !announced.update.some(rule => rule.applies(entry, world)))).map(group => `${group.door} ${group.where}`);
	const rows = Object.entries(after.rows).flatMap(([table, sorts]) => Object.entries(sorts).filter(([how, list]) => list.length && !announcedRows.update[`${table} ${how}`]).map(([how, list]) => `${list.length} ${table} ${how}`));
		const log = Object.entries(after.log).flatMap(([table, sorts]) => Object.entries(sorts).filter(([, list]) => list.length).map(([how, list]) => `${list.length} ${table} ${how}`));
	return { screens, rows, files: after.files.filter(line => !announcedFiles.update.some(({ line: known }) => known.test(line))), log };
};
const clean = compare(await picture(newer, 'clean'));
assert.deepEqual(clean, { screens: [], rows: [], files: [], log: [] }, 'without damage nothing may be reported');
console.log('without damage: nothing is reported');
let unseen = 0;
for (const name of argument('--spoil')?.split(',') ?? Object.keys(SPOILERS)) {
	let told;
	try { const after = await picture(newer, name, SPOILERS[name]); told = compare(after); told.what = after.what; } catch (error) { told = { what: name, screens: [], rows: [], files: [], refused: error.message.slice(0, 160) }; }
	const noticed = told.refused || told.screens.length || told.rows.length || told.files.length || told.log.length;
	if (!noticed) unseen++;
	console.log(`${noticed ? 'noticed    ' : 'NOT NOTICED'} ${name} (${told.what}): ${told.refused ? `the server or the reader refuses: ${told.refused}` : `on screens: ${told.screens.slice(0, 3).join('; ') || 'nothing'}; in the database: ${told.rows.join(', ') || 'nothing'}; beside it: ${told.files.slice(0, 2).join('; ') || 'nothing'}; from the log: ${told.log.slice(0, 2).join(', ') || 'nothing'}`}`);
}
if (unseen) { console.error(`${unseen} kinds of damage were not noticed`); process.exitCode = 1; }
await throwAway(root);
