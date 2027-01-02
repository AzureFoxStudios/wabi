// Somebody who lets a friend in, or comes to one, never has to know what the way between two houses is made of.
import { expect, test } from 'bun:test';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import th from '../i18n/locales/th.json';

const FORBIDDEN = {
	en: /\b(tunnels?|relays?|ports?|prox(y|ies)|keys?|tailcat|socks|NAT)\b/i,
	es: /\b(t[uú]nel(es)?|retransmisor|rel[eé]s?|puertos?|proxys?|claves?|tailcat|socks|NAT)\b/i,
	th: /อุโมงค์|รีเลย์|พอร์ต|พร็อกซี|กุญแจ|คีย์|tailcat/i
};
/** Under "Hosting settings", for people who run a server of their own: private access by its name, and copies, where real keys lie. */
const FOR_OWNERS = ['guest_hint', 'connect_1', 'connect_2', 'connect_3', 'data_accounts', 'snapshot_note', 'restore_note', 'confirm_restore', 'msg_snapshot_restored'];

for (const [language, words] of Object.entries({ en, es, th })) {
	test(`the host's and the friend's page speak plainly: ${language}`, () => {
		const all = { ...Object.fromEntries(Object.entries(words.host_page).filter(([name]) => !FOR_OWNERS.includes(name))), ...words.join_page };
		const found = Object.entries(all).filter(([, text]) => typeof text === 'string' && FORBIDDEN[language as 'en'].test(text));
		expect(found).toEqual([]);
		expect(words.host_page.connect_2).not.toMatch(language === 'th' ? /รีเลย์|เซิร์ฟเวอร์ส่งต่อ/ : /relay|servidor intermedio/i);
	});
}
