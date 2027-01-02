// From what the page saw to numbers.
const sorted = (all) => [...all].sort((a, b) => a - b);
export const at = (all, part) => { const s = sorted(all); return s.length ? s[Math.min(s.length - 1, Math.floor(part * s.length))] : NaN; };
const r = (n) => Math.round(n * 10) / 10;
/** Work of each key: all the main thread did from the key until 70 ms later (keys come 120 ms apart). */
export function keySums({ gaps, keys }) {
  const work = keys.map(({ heard }) => gaps.reduce((sum, [from, ms]) => sum + (from + ms > heard - 1 && from < heard + 70 ? ms : 0), 0));
  const wait = keys.filter((key) => key.shown).map(({ sent, shown }) => shown - sent);
  return { keys: keys.length, work: r(at(work, .5)), work95: r(at(work, .95)), letter: r(at(wait, .5)), letter95: r(at(wait, .95)) };
}
export function frameSums({ gaps, frames }) {
  const steps = frames.slice(1).map((one, i) => one - frames[i]);
  const total = frames.at(-1) - frames[0];
  // What the page itself did for each picture, without the waiting for the screen to be drawn.
  let g = 0; const work = frames.slice(1).map((end, i) => { let sum = 0; while (g < gaps.length && gaps[g][0] + gaps[g][1] <= end + 0.5) { if (gaps[g][0] >= frames[i] - 0.5 || gaps[g][0] + gaps[g][1] > frames[i]) sum += gaps[g][1]; g++; } return sum; });
  return { work: r(at(work, .5)), work95: r(at(work, .95)), workMost: r(Math.max(...work)), work33: work.filter((one) => one > 33.4).length, frames: steps.length, median: r(at(steps, .5)), p95: r(at(steps, .95)), worst: r(Math.max(...steps)), over33: steps.filter((one) => one > 33.4).length, longest: r(Math.max(0, ...gaps.map(([, ms]) => ms))), busy: r(gaps.reduce((sum, [, ms]) => sum + ms, 0) / total * 100) };
}
/** What one arriving message costs. */
export function arrivalSums({ gaps }, count) { return { each: r(gaps.reduce((sum, [, ms]) => sum + ms, 0) / count), longest: r(Math.max(0, ...gaps.map(([, ms]) => ms))) }; }
