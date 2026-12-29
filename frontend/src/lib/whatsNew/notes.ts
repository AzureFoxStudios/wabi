/** Wabi's own change notes, as they were when this build was made. Loaded only when somebody looks. */
import { groupChangeNotes, isChangeNotePath, readChangeNote, type ChangeNote } from '../../../../shared/changeNotes';

const texts = import.meta.glob<string>('../../../../changes/*/*.md', { query: '?raw', import: 'default', eager: true });
const pictures = import.meta.glob<string>('../../../../changes/*/*.{webp,png,jpg}', { query: '?url', import: 'default', eager: true });

const inProject = (path: string) => path.replace(/^(?:\.\.\/)+/, '');
const pictureUrls = new Map(Object.entries(pictures).map(([path, url]) => [inProject(path), url]));

export const releases = groupChangeNotes(
	Object.entries(texts).map(([path, text]) => [inProject(path), text]).filter(([path]) => isChangeNotePath(path)).map(([path, text]) => readChangeNote(path, text))
);
export const pictureOf = (note: ChangeNote): string | null => (note.picture ? pictureUrls.get(`changes/${note.release}/${note.picture}`) ?? null : null);
export const pullRequestUrl = (number: number): string => `https://github.com/AzureFoxStudios/wabi/pull/${number}`;
