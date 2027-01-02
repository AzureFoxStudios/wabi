// Which window does Ctrl+W in a panel's window take away? node .bench/ctrlw.mjs APP
import { startApp, sh, sleep } from './lab.mjs';
const app = await startApp(process.argv[2], { extraEnv: { GDK_BACKEND: 'x11' } });
const seen = () => sh('xdotool', 'search', '--onlyvisible', '--name', 'Wabi').split('\n').map((id) => sh('xdotool', 'getwindowname', id)).join(' | ');
try {
  await app.menu(); await app.press('[role=menuitem]', '^Open in a new window'); await sleep(3000);
  const id = sh('xdotool', 'search', '--onlyvisible', '--name', '^#?general').split('\n').at(-1); console.log('ok   before:', seen());
  sh('xdotool', 'windowactivate', id); await sleep(700); sh('xdotool', 'key', 'ctrl+w'); await sleep(1500); console.log('ok   after: ', seen());
} catch (error) { console.error('FAIL', error.message); }
await app.stop();
