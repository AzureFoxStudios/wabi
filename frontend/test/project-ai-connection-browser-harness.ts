import { mount } from 'svelte';
import '../src/styles/styles.css';
import Connection from '../src/lib/components/ProjectAIConnection.svelte';
import { darkTheme } from '../src/lib/theme/themes';
import { applyTheme } from '../src/lib/theme/themeManager';
import { initI18n } from '../src/lib/i18n';
// The component's text comes from the locale files; English renders without waiting.
initI18n();
applyTheme(darkTheme);
mount(Connection, { target: document.getElementById('harness')!, props: { channelId: 'ch_test' } });
