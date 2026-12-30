import { describe, expect, test } from 'bun:test';
import {
	SEARCH_RESULT_LIMIT,
	buildTree,
	collapseCrumbs,
	crumbs,
	fileGlyph,
	folderNodes,
	nearestFolder,
	parentFolder,
	searchFiles,
	splitPath
} from './filesBrowse';
import { listIsAbout } from './fileSearch';

const FILES = [
	{ path: 'README.md', size: 10 },
	{ path: 'docs/design/CONTRACT.md', size: 20 },
	{ path: 'docs/design/LANGUAGE.md', size: 30 },
	{ path: 'docs/notes.txt', size: 40 },
	{ path: 'src/lib/a.ts', size: 50 },
	{ path: 'logo.PNG', size: 60 }
];
const tree = buildTree(FILES);

describe('folderNodes', () => {
	test('the root lists folders first, then files, each alphabetical', () => {
		const names = folderNodes(tree, '')!.map((n) => `${n.isFolder ? 'd' : 'f'}:${n.name}`);
		expect(names).toEqual(['d:docs', 'd:src', 'f:logo.PNG', 'f:README.md']);
	});

	test('a nested folder lists only its direct children', () => {
		const names = folderNodes(tree, 'docs')!.map((n) => n.name);
		expect(names).toEqual(['design', 'notes.txt']);
		expect(folderNodes(tree, 'docs/design')!.map((n) => n.path)).toEqual(['docs/design/CONTRACT.md', 'docs/design/LANGUAGE.md']);
	});

	test('a folder that does not exist (or is a file) is null, never an empty list', () => {
		expect(folderNodes(tree, 'nope')).toBeNull();
		expect(folderNodes(tree, 'docs/nope')).toBeNull();
		expect(folderNodes(tree, 'README.md')).toBeNull();
	});

	test('an empty space has a root with nothing in it', () => {
		expect(folderNodes(buildTree([]), '')).toEqual([]);
	});
});

describe('nearestFolder', () => {
	test('an existing folder is kept', () => {
		expect(nearestFolder(tree, 'docs/design')).toBe('docs/design');
		expect(nearestFolder(tree, '')).toBe('');
	});

	test('a removed folder falls back to the deepest ancestor that still exists', () => {
		expect(nearestFolder(tree, 'docs/design/gone/deeper')).toBe('docs/design');
		expect(nearestFolder(tree, 'gone/deeper')).toBe('');
	});
});

describe('breadcrumbs', () => {
	test('the root has none; each level carries its full path', () => {
		expect(crumbs('')).toEqual([]);
		expect(crumbs('docs/design')).toEqual([
			{ name: 'docs', path: 'docs' },
			{ name: 'design', path: 'docs/design' }
		]);
	});

	test('a short trail is not folded', () => {
		const list = crumbs('a/b');
		expect(collapseCrumbs(list)).toEqual({ gapTarget: null, tail: list });
	});

	test('a long trail keeps the last two and the fold opens the folder just above them', () => {
		const { gapTarget, tail } = collapseCrumbs(crumbs('a/b/c/d/e'));
		expect(tail.map((c) => c.path)).toEqual(['a/b/c/d', 'a/b/c/d/e']);
		expect(gapTarget).toBe('a/b/c');
	});

	test('folding three levels to two points the fold at the first level', () => {
		const { gapTarget, tail } = collapseCrumbs(crumbs('a/b/c'));
		expect(tail.map((c) => c.name)).toEqual(['b', 'c']);
		expect(gapTarget).toBe('a');
	});
});

describe('paths', () => {
	test('parentFolder and splitPath treat root-level files as having no folder', () => {
		expect(parentFolder('a/b/c.txt')).toBe('a/b');
		expect(parentFolder('c.txt')).toBe('');
		expect(splitPath('docs/design/CONTRACT.md')).toEqual({ name: 'CONTRACT.md', dir: 'docs/design' });
		expect(splitPath('c.txt')).toEqual({ name: 'c.txt', dir: '' });
	});
});

describe('fileGlyph', () => {
	test('folders, images, text/code and everything else get distinct glyphs (case-insensitive)', () => {
		expect(fileGlyph('docs', true)).toBe('folder');
		expect(fileGlyph('logo.PNG')).toBe('image');
		expect(fileGlyph('a/b/main.rs')).toBe('code');
		expect(fileGlyph('notes.md')).toBe('code');
		expect(fileGlyph('archive.zip')).toBe('file');
		expect(fileGlyph('no-extension')).toBe('file');
	});
});

describe('searchFiles', () => {
	test('an empty or blank query matches nothing', () => {
		expect(searchFiles(FILES, '')).toEqual({ items: [], total: 0 });
		expect(searchFiles(FILES, '   ')).toEqual({ items: [], total: 0 });
	});

	test('matching is case-insensitive and looks through folder names too', () => {
		expect(searchFiles(FILES, 'readme').items.map((f) => f.path)).toEqual(['README.md']);
		expect(searchFiles(FILES, 'DESIGN').items.map((f) => f.path)).toEqual(['docs/design/CONTRACT.md', 'docs/design/LANGUAGE.md']);
	});

	test('every word must match, in any order', () => {
		expect(searchFiles(FILES, 'md design').total).toBe(2);
		expect(searchFiles(FILES, 'lib docs').total).toBe(0);
	});

	test('results are capped, and the total says how many were left out', () => {
		const many = Array.from({ length: SEARCH_RESULT_LIMIT + 25 }, (_, i) => ({ path: `f/file-${i}.txt`, size: i }));
		const out = searchFiles(many, 'file');
		expect(out.items).toHaveLength(SEARCH_RESULT_LIMIT);
		expect(out.total).toBe(SEARCH_RESULT_LIMIT + 25);
	});

	test('numbers sort as numbers, so file2 comes before file10', () => {
		const out = searchFiles([{ path: 'file10.txt', size: 1 }, { path: 'file2.txt', size: 1 }], 'file');
		expect(out.items.map((f) => f.path)).toEqual(['file2.txt', 'file10.txt']);
	});

	test('what was found, or was not, belongs to the text it was searched for', () => {
		expect(listIsAbout(' plan ', 'plan')).toBe(true);
		// Nobody has looked for "plan" yet, only for "zzz".
		expect(listIsAbout('plan', 'zzz')).toBe(false);
		expect(listIsAbout('plan', '')).toBe(false);
		expect(listIsAbout('', '')).toBe(false);
	});

	test('the input list is not reordered', () => {
		const input = [{ path: 'b.txt', size: 1 }, { path: 'a.txt', size: 1 }];
		searchFiles(input, 'txt');
		expect(input.map((f) => f.path)).toEqual(['b.txt', 'a.txt']);
	});
});
