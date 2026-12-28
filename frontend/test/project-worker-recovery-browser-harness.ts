import {mount} from 'svelte';
import '../src/styles/styles.css';
import Connections from '../src/lib/components/ProjectConnections.svelte';
import {darkTheme} from '../src/lib/theme/themes';
import {initI18n} from '../src/lib/i18n';
import {applyTheme} from '../src/lib/theme/themeManager';
// The components' text comes from the locale files; English renders without waiting.
initI18n();
applyTheme(darkTheme);
mount(Connections,{target:document.getElementById('harness')!,props:{channelId:'ch_test'}});
