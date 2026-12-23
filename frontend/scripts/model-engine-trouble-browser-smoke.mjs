// The second half of model-engine-browser-smoke.mjs: broken files, large files, and closing the viewer
// while it loads. A script of its own, because each check has six minutes on GitHub.
//   node scripts/model-engine-trouble-browser-smoke.mjs [desktop|phone]
import 'playwright'; // run-browser-checks.mjs knows a browser check by this import
process.argv = [...process.argv.slice(0, 2), process.argv[2] ?? '', 'trouble'];
await import('./model-engine-browser-smoke.mjs');
