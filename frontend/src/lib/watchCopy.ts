/** Words for the Watch view and the line above the messages. Loaded with those screens. */
import { get } from 'svelte/store';
import { locale } from 'svelte-i18n';

const en = {
	join: 'Join',
	join_lead: 'Join to watch with everyone, at the same second.',
	nothing_yet: 'Nothing is playing',
	pick_channel: 'Open a channel to watch together.',
	player: 'Video',
	now: 'Now',
	people: '{n} watching',
	play: 'Play',
	pause: 'Pause',
	skip: 'Skip',
	ask_pause: 'Ask to pause',
	volume: 'Volume',
	sound_on: 'Sound on',
	who_controls: 'Who controls it',
	everybody: 'Everybody',
	starter: 'Whoever started it',
	by_vote: 'By vote',
	paste: 'Paste a YouTube link',
	add: 'Add',
	bad_link: 'That is not a YouTube video.',
	move_up: 'Move up',
	move_down: 'Move down',
	remove: 'Take out',
	leave: 'Leave',
	notice: '{name} is watching {title}, {n} people',
	someone: 'Someone',
	a_video: 'a video',
	vote_line: 'Vote to {action}: {yes} of {needed}',
	vote_yes: 'Yes',
	vote_no: 'No'
};

const es: typeof en = {
	join: 'Unirse',
	join_lead: 'Al unirse, el video va al mismo segundo que el resto.',
	nothing_yet: 'No hay nada en curso',
	pick_channel: 'Abre un canal para ver juntos.',
	player: 'Video',
	now: 'Ahora',
	people: '{n} mirando',
	play: 'Seguir',
	pause: 'Pausa',
	skip: 'Saltar',
	ask_pause: 'Pedir pausa',
	volume: 'Volumen',
	sound_on: 'Activar sonido',
	who_controls: 'Quién lo controla',
	everybody: 'Cualquiera',
	starter: 'Quien lo empezó',
	by_vote: 'Por voto',
	paste: 'Pega un enlace de YouTube',
	add: 'Añadir',
	bad_link: 'Eso no es un video de YouTube.',
	move_up: 'Subir',
	move_down: 'Bajar',
	remove: 'Quitar',
	leave: 'Salir',
	notice: '{name} está viendo {title}, {n} personas',
	someone: 'Alguien',
	a_video: 'un video',
	vote_line: 'Voto para {action}: {yes} de {needed}',
	vote_yes: 'Sí',
	vote_no: 'No'
};

const th: typeof en = {
	join: 'เข้าร่วม',
	join_lead: 'เข้าร่วมเพื่อดูพร้อมกันในวินาทีเดียวกัน',
	nothing_yet: 'ยังไม่มีวิดีโอ',
	pick_channel: 'เปิดช่องเพื่อดูด้วยกัน',
	player: 'วิดีโอ',
	now: 'ตอนนี้',
	people: '{n} คนกำลังดู',
	play: 'เล่น',
	pause: 'หยุดชั่วคราว',
	skip: 'ข้าม',
	ask_pause: 'ขอให้หยุด',
	volume: 'ระดับเสียง',
	sound_on: 'เปิดเสียง',
	who_controls: 'ใครควบคุม',
	everybody: 'ทุกคน',
	starter: 'คนที่เริ่ม',
	by_vote: 'โดยการโหวต',
	paste: 'วางลิงก์ YouTube',
	add: 'เพิ่ม',
	bad_link: 'นี่ไม่ใช่วิดีโอ YouTube',
	move_up: 'เลื่อนขึ้น',
	move_down: 'เลื่อนลง',
	remove: 'เอาออก',
	leave: 'ออก',
	notice: '{name} กำลังดู {title} · {n} คน',
	someone: 'มีคน',
	a_video: 'วิดีโอ',
	vote_line: 'โหวตเพื่อ{action}: {yes} จาก {needed}',
	vote_yes: 'เห็นด้วย',
	vote_no: 'ไม่'
};

const packs = { en, es, th };

export function watchWord(key: keyof typeof en, values: Record<string, string | number> = {}): string {
	const pack = packs[(get(locale) as keyof typeof packs) || 'en'] ?? en;
	return pack[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ''));
}
