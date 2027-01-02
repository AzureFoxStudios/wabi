import { veiled } from './hiddenWords';
import { stripHtmlTags } from './stripHtmlTags';
import { flowsAsWords } from './flow/fences';
/** Automatic file previews are deliberately small, text-only, and escaped by Svelte. */
export function canPreviewLoreText(path: string, bytes: number): boolean {
 return Number.isFinite(bytes) && bytes >= 0 && bytes <= 65536 && /\.(txt|md|rs|ts|tsx|js|jsx|json|toml|yaml|yml|py|css|html|svelte|sh|c|cpp|h|go|sql)$/i.test(path);
}
export function loreTextExcerpt(content: string): string {
 return content.split('\n').slice(0,12).join('\n').slice(0,1600);
}

/** The first `most` characters, ended at a word and with "…" when anything was left out. */
export function clip(text: string, most: number): string {
 if (text.length <= most) return text;
 const cut = text.slice(0, most - 1);
 const space = cut.search(/\s+\S*$/);
 return `${(space > most * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

/** Plain summary text excludes image destinations and Markdown formatting. */
export function wikiCardExcerpt(body: string): string {
 return clip(plainWords(body), 180);
}

/** A post or page as plain words on one line: a flow map by its title, no Markdown marks, link targets, table rules or list dashes, and nothing a spoiler hides (the marks `markdown.ts` reads). */
export function plainWords(body: string): string {
 const words = flowsAsWords(veiled(body))
  .replace(/!\[[^\]]*\]\([^)]*\)/g,'')
  .replace(/\[\[(?:[^\]|\n]*\|)?([^\]\n]+)\]\]/g,'$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
  .split('\n')
  .filter(line => !/^\s*\|?[\s|:-]*-{3}[\s|:-]*$/.test(line))
  .map(line => (/^\s*\|.*\|\s*$/.test(line) ? line.replace(/\|/g,' ') : line.replace(/^\s*[-+]\s+/,'')))
  .join('\n');
 return stripHtmlTags(words).replace(/[#*`>]/g,'').replace(/\s+/g,' ').trim();
}
