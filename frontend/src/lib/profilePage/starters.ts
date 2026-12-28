/**
 * Pages to begin with: a look, a frame, a few stickers and empty blocks to fill. Nothing in them says
 * anything about the person, and what stays empty is not published.
 */
import { newBlock, newPage, type BlockType, type PageFrame, type ProfilePage } from './model';

export interface Starter { id: string; look: string; frame: PageFrame; stickers: string[]; scatter: number; blocks: BlockType[] }

export const STARTERS: readonly Starter[] = [
	{ id: 'market', look: 'nganwat', frame: 'polaroid', stickers: ['🏮', '🎡', '🍡', '🎈'], scatter: 7, blocks: ['about', 'pictures', 'now', 'hello'] },
	{ id: 'zine', look: 'riso', frame: 'tape', stickers: ['⭐', '💬', '✏️', '🌶️'], scatter: 3, blocks: ['about', 'top', 'quote', 'links'] },
	{ id: 'arcade', look: 'joker', frame: 'stamp', stickers: ['🕹️', '👾', '🍒', '💥'], scatter: 11, blocks: ['games', 'top', 'play', 'now'] },
	{ id: 'garage', look: 'grunge', frame: 'tape', stickers: ['🎸', '⚡', '🖤'], scatter: 5, blocks: ['top', 'pictures', 'now', 'links'] },
	{ id: 'lagoon', look: 'aero', frame: 'ring', stickers: ['🫧', '🐠', '☀️', '🐚'], scatter: 9, blocks: ['about', 'pictures', 'now', 'links'] },
	{ id: 'garden', look: 'forest', frame: 'petals', stickers: ['🌿', '🍄', '🐌'], scatter: 2, blocks: ['about', 'quote', 'now', 'hello'] }
];

export function startPage(starter: Starter | null): ProfilePage {
	const page = newPage();
	if (!starter) return { ...page, blocks: [newBlock('about')] };
	return { ...page, look: starter.look, frame: starter.frame, stickers: [...starter.stickers], scatter: starter.scatter, blocks: starter.blocks.map(newBlock) };
}
