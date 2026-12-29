// Deterministic stand-ins for two independent reviewers. No model, tools or game input.
import { parentPort, workerData } from 'node:worker_threads';

const { role, samples } = workerData;
const findings = [];
let priorScore = 0;
for (const sample of samples) {
  const { score, pickup, warning, evidence, x, pixels } = sample;
  if (role === 'gameplay' && pickup && score !== priorScore + 1) findings.push({ evidence, issue: 'pickup' });
  if (role === 'rendering') {
    if (warning === 'pickup_without_point') findings.push({ evidence, issue: 'pickup' });
    const data = Buffer.from(pixels, 'base64');
    const offset = (24 * 64 + x + 2) * 3;
    if (data.readUIntBE(offset, 3) !== 0x00ffff) findings.push({ evidence, issue: 'dropout' });
  }
  priorScore = score;
}
parentPort.postMessage({ seen: samples.map(s => s.evidence), findings });
