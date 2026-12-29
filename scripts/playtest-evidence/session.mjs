import { createHash } from 'node:crypto';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const budget = 5;
const deny = () => { throw new Error('Invalid or unauthorized fixture operation'); };
const roles = ['gameplay', 'rendering'];
const issues = {
  pickup: ['Pickup does not award a point', 'Score increases by one', 'Score stays at zero'],
  dropout: ['Runner disappears', 'Cyan runner remains visible', 'Runner pixels absent at its recorded position']
};

// In-process fixture capabilities. Only the harness holds this object.
// Review workers receive copies of approved samples, never the session or grants.
export function session({ consent, build, approved }) {
  if (consent !== true || !/^[a-f0-9]{64}$/.test(build) || !Array.isArray(approved) ||
      !approved.length || approved.some(role => !roles.includes(role))) deny();
  const scope = Object.freeze({ project: 'fixture-only', scene: 'res://Relay.tscn', build });
  const frames = [], drafts = new Map(), grants = new Map();
  let ended = false;
  const active = () => { if (ended) deny(); };
  const grant = key => {
    active();
    const entry = grants.get(key);
    if (!entry?.online) deny();
    return entry;
  };
  const status = () => ({
    ended, samples: frames.length, budget,
    observers: [...grants.values()].map(({ role, online, cursor }) => ({ role, online, cursor }))
  });
  return {
    status,
    subscribe(role) {
      active();
      if (!approved.includes(role) || [...grants.values()].some(g => g.role === role)) deny();
      const key = Symbol();
      grants.set(key, { role, online: true, cursor: 0 });
      return key;
    },
    disconnect(key) { grant(key).online = false; },
    resume(key) {
      active();
      const entry = grants.get(key);
      if (!entry || entry.online) deny();
      entry.online = true;
    },
    revoke(key) { active(); if (!grants.delete(key)) deny(); },
    record(row) {
      active();
      const { tick, score, pickup, x, warning, pixels } = row;
      if (frames.length >= budget || tick !== [0, 15, 18, 30, 45][frames.length] ||
          !Number.isSafeInteger(score) || score < 0 || pickup !== (tick === 18) || x !== 4 + tick ||
          !['', 'pickup_without_point'].includes(warning) || typeof pixels !== 'string' ||
          pixels.length !== 9216 || !/^[a-zA-Z0-9+/]+$/.test(pixels)) deny();
      // Deliberately whitelist the event fields. Never forward raw engine logs.
      const sample = { ...scope, tick, ms: tick * 1000 / 60, score, pickup, x, warning, pixels };
      frames.push({ ...sample, evidence: digest(JSON.stringify(sample)) });
    },
    read(key) {
      const entry = grant(key);
      const rows = structuredClone(frames.slice(entry.cursor));
      entry.cursor = frames.length;
      return rows;
    },
    propose(key, { evidence, issue }) {
      const { role, cursor } = grant(key);
      const sample = frames.slice(0, cursor).find(row => row.evidence === evidence);
      if (!sample || !Object.hasOwn(issues, issue) || (issue === 'dropout' && role !== 'rendering')) deny();
      const { project, scene, build, tick, ms } = sample;
      const id = digest(JSON.stringify([project, build, scene, tick, issue]));
      const [title, expected, actual] = issues[issue];
      if (!drafts.has(id)) drafts.set(id, {
        id, project, scene, build, tick, ms, evidence, title, expected, actual,
        reproduce: 'Start Relay at 60 Hz and inspect tick ' + tick + ' from the initial state.',
        confidence: 'High for synthetic fixture only', reviewers: [], decision: 'pending human review'
      });
      const draft = drafts.get(id);
      if (!draft.reviewers.includes(role)) draft.reviewers.push(role);
    },
    end() {
      active();
      ended = true;
      grants.clear();
      return { ...scope, status: status(), frames: structuredClone(frames), drafts: structuredClone([...drafts.values()]) };
    }
  };
}
