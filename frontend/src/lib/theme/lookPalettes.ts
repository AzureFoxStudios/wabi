/**
 * Palettes of the looks (see looks.ts): themes with their own title face, material and scenery.
 *
 * `look.scene` is the darkest and the lightest tone of the picture behind the panels, measured on the
 * finished file (scripts/render-look-art.mjs prints both). looks.test.ts lays the see-through columns
 * over them and checks the text on top, so a redrawn picture needs its new numbers here.
 */
import type { BasePalette } from './buildTokens';

export const aeroPalette: BasePalette = {
	id: 'aero',
	character: 'aero',
	name: 'Frutiger Aero',
	description: 'Glossy 2007 desktop: glass, sky, grass, bubbles.',
	bgBase: '#f3fbff',
	bgRaised: '#cfeafa',
	bgSunken: '#ffffff',
	textPrimary: '#06263d',
	textSecondary: '#23475f',
	textMuted: '#35586f',
	accent: '#08549a',
	accentSecondary: '#2f8f16',
	statusOnline: '#2f9a1c',
	statusAway: '#b87400',
	statusBusy: '#cf2f2f',
	statusOffline: '#7f99a8',
	success: '#2f8f16',
	info: '#08549a',
	warning: '#a86800',
	danger: '#c02626',
	ambient: { effect: 'bubbles', color: '#ffffff', color2: '#8fdcff', color3: '#b8f26a', intensity: 0.8, size: 1, speed: 1 },
	look: {
		side: 0.74,
		stage: 0.86,
		scene: ['#0b70c5', '#f6fcfe'],
		paints: ['#1f8fe6', '#7fd0ff', '#5fbf1f', '#c9f27a', '#ffffff', '#06406f']
	}
};

export const grungePalette: BasePalette = {
	id: 'grunge',
	character: 'grunge',
	name: 'Grunge',
	description: 'Torn flyers, spray paint, label tape. No round corners.',
	bgBase: '#161310',
	bgRaised: '#2b2620',
	bgSunken: '#0c0a08',
	textPrimary: '#f0e8d8',
	textSecondary: '#cdc2ae',
	textMuted: '#b3a78f',
	accent: '#e5ab2e',
	accentSecondary: '#d4553a',
	statusOnline: '#9db350',
	statusAway: '#e5ab2e',
	statusBusy: '#e0624a',
	statusOffline: '#7b7263',
	success: '#9db350',
	info: '#8fb0b8',
	warning: '#e5ab2e',
	danger: '#ea6a52',
	ambient: { effect: 'dust', color: '#f0e8d8', color2: '#0c0a08', intensity: 0.6, size: 1, speed: 1 },
	look: {
		side: 0.74,
		stage: 0.9,
		scene: ['#060606', '#91856c'],
		paints: ['#e5ab2e', '#8c2f1b', '#cfc3a8', '#1a1613', '#5d6a2c']
	}
};

export const risoPalette: BasePalette = {
	id: 'riso',
	character: 'riso',
	name: 'Riso Zine',
	description: 'Pink and blue print on cream paper, a little out of line.',
	bgBase: '#f8f2e4',
	bgRaised: '#ffd9e8',
	bgSunken: '#fffdf6',
	textPrimary: '#1b2553',
	textSecondary: '#313c6e',
	textMuted: '#434d7c',
	accent: '#b80f62',
	accentSecondary: '#2f45b5',
	statusOnline: '#23804b',
	statusAway: '#a86200',
	statusBusy: '#c42343',
	statusOffline: '#8a8fa8',
	success: '#23804b',
	info: '#2f45b5',
	warning: '#a86200',
	danger: '#bd1f3e',
	ambient: { effect: 'none', intensity: 0 },
	look: {
		side: 0.8,
		stage: 0.92,
		scene: ['#4c2180', '#f6efdf'],
		paints: ['#ff48b0', '#3a4fc4', '#f8f2e4', '#ffe14d', '#1b2553']
	}
};

/* ---------- Thai looks: craft and street life. No Buddha images, royal emblems or the flag. ---------- */

export const krathongPalette: BasePalette = {
	id: 'krathong',
	character: 'krathong',
	name: 'Loy Krathong · ลอยกระทง',
	description: 'Full moon, paper lanterns and krathong on the river.',
	bgBase: '#0d1233',
	bgRaised: '#232a58',
	bgSunken: '#080b22',
	textPrimary: '#fff4de',
	textSecondary: '#ddd3da',
	textMuted: '#bdb4ca',
	accent: '#ffc861',
	accentSecondary: '#f58fb0',
	statusOnline: '#8fdc9c',
	statusAway: '#ffc861',
	statusBusy: '#ff8080',
	statusOffline: '#7d80a6',
	success: '#8fdc9c',
	info: '#9fc3ff',
	warning: '#ffc861',
	danger: '#ff8a8a',
	ambient: { effect: 'lanterns', color: '#ffbf57', color2: '#fff3bf', color3: '#d9602b', intensity: 0.85, size: 1, speed: 1 },
	look: {
		side: 0.76,
		stage: 0.86,
		scene: ['#060a23', '#eec483'],
		paints: ['#ffc861', '#f58fb0', '#4f9a49', '#1d4a26', '#ff9b45', '#0a0e2a']
	}
};

export const khaomaPalette: BasePalette = {
	id: 'khaoma',
	character: 'khaoma',
	name: 'Pha Khao Ma · ผ้าขาวม้า',
	description: 'Red and indigo checked cloth with stitched seams.',
	bgBase: '#fdf8ec',
	bgRaised: '#f3e1cf',
	bgSunken: '#fffefa',
	textPrimary: '#2a1412',
	textSecondary: '#573a32',
	textMuted: '#694a40',
	accent: '#a51b2b',
	accentSecondary: '#1e3a78',
	statusOnline: '#2f7d3f',
	statusAway: '#a46300',
	statusBusy: '#b3202e',
	statusOffline: '#9c8478',
	success: '#2f7d3f',
	info: '#1e3a78',
	warning: '#a46300',
	danger: '#b3202e',
	ambient: { effect: 'none', intensity: 0 },
	look: {
		side: 0.88,
		stage: 0.965,
		scene: ['#1c3164', '#eae6db'],
		paints: ['#b21e2c', '#1e3468', '#fcf5e7', '#dea034', '#5e1019']
	}
};

export const nganwatPalette: BasePalette = {
	id: 'nganwat',
	character: 'nganwat',
	name: 'Ngan Wat · งานวัด',
	description: 'Temple fair at night: big wheel, tents, neon tubes, painted signs.',
	bgBase: '#1a0930',
	bgRaised: '#3b1a62',
	bgSunken: '#10041f',
	textPrimary: '#fff8e6',
	textSecondary: '#eadaf2',
	textMuted: '#cdb6dc',
	accent: '#ffd426',
	accentSecondary: '#ff6aa6',
	statusOnline: '#35e68a',
	statusAway: '#ffd426',
	statusBusy: '#ff7a7a',
	statusOffline: '#8f78a8',
	success: '#35e68a',
	info: '#3fd5ff',
	warning: '#ffa23a',
	danger: '#ff8585',
	ambient: { effect: 'fireworks', color: '#ff3d8b', color2: '#ffd426', color3: '#3fd5ff', intensity: 0.7, size: 1, speed: 1 },
	look: {
		side: 0.76,
		stage: 0.87,
		scene: ['#0d0420', '#fedd77'],
		paints: ['#ff3d8b', '#ffd426', '#35e68a', '#3fd5ff', '#d3182e', '#12041f']
	}
};

export const LOOK_PALETTES: BasePalette[] = [aeroPalette, grungePalette, risoPalette, krathongPalette, khaomaPalette, nganwatPalette];
