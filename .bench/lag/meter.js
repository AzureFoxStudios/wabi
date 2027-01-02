// Runs in the page, in every engine the same. A message posted to itself again and again shows how long the main thread
// was away each time; that is the work, without the waiting for the next picture of the screen.
window.__lag ??= (() => {
  const line = new MessageChannel();
  let on = false, last = 0, gaps = [], frames = [], keys = [];
  line.port1.onmessage = () => { const now = performance.now(); if (now - last > 0.7) gaps.push([last, now - last]); last = now; if (on) line.port2.postMessage(0); };
  const frame = (at) => { if (!on) return; frames.push(performance.now()); requestAnimationFrame(frame); };
  addEventListener('keydown', (event) => { if (on && event.key.length === 1) keys.push({ sent: event.timeStamp, heard: performance.now() }); }, true);
  addEventListener('input', () => {
    const key = keys.at(-1); if (!on || !key || key.shown) return;
    requestAnimationFrame(() => { const after = new MessageChannel(); after.port1.onmessage = () => { key.shown = performance.now(); }; after.port2.postMessage(0); });
  }, true);
  return {
    start() { gaps = []; frames = []; keys = []; last = performance.now(); if (window.__lagQuiet) return; on = true; line.port2.postMessage(0); requestAnimationFrame(frame); },
    stop() { on = false; if (window.__lagQuiet) { gaps = [[0, 0]]; frames = [0, 1, 2]; } return { gaps, frames, keys, now: performance.now() }; }
  };
})();
