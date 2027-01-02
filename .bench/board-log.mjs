// Trial only: the board writes down when it reads and what comes of it. Run at the top of a checkout.
import { readFileSync, writeFileSync } from 'node:fs';
const path = 'frontend/src/lib/components/business/SharedProjectBoard.svelte';
let text = readFileSync(path, 'utf8');
for (const [from, to] of [
	['		const epoch = ++requestEpoch;\n', "		const epoch = ++requestEpoch; const at = performance.now(); console.log(`[board] ${Math.round(at)} read ${epoch}${quiet ? ' quiet' : ''}${anew ? ' anew' : ''}`);\n"],
	['			answered = true;\n			refused', '			answered = true; console.log(`[board] ${Math.round(performance.now())} answer ${epoch} after ${Math.round(performance.now() - at)}, newest ${requestEpoch}`);\n			refused'],
	['		} catch (cause) {\n			if (epoch !== requestEpoch || !currentVisit(owner)) return;\n			const noAnswer', "		} catch (cause) {\n			console.log(`[board] ${Math.round(performance.now())} failed ${epoch}${quiet ? ' quiet' : ''} after ${Math.round(performance.now() - at)}, newest ${requestEpoch}: ${cause}`);\n			if (epoch !== requestEpoch || !currentVisit(owner)) return;\n			const noAnswer"]
]) { if (text.split(from).length !== 2) throw new Error(from); text = text.replace(from, () => to); }
writeFileSync(path, text);
