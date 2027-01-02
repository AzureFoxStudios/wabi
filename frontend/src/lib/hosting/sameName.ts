interface Known { url: string; effectiveName: string; frontendMetadata?: { displayName?: string | null } | null; launchPageBranding?: { brandName?: string | null } | null }

/** Letters of other scripts next to the Latin one each looks like, capitals first: “В” looks like B, “в” goes with it. */
const TWINS = new Map(('АAВBЕEЅSІIЈJКKМMНHОOРPСCТTУYХXԌGԚQԜWΑAΒBΕEΖZΗHΙIΚKΜMΝNΟOΡPΤTΥYΧX'
	+ 'аaвbеeѕsіiјjкkмmнhоoрpсcтtуyхxһhԁdԛqԝwӏlѵvαaιiκkοoρpτtυuχxνvօoսuհhցgոnɑaɡgıi').match(/../gu)!
	.map((pair) => [...pair] as [string, string]));
const plain = (text: string) => text.normalize('NFKC').replace(/[\p{Cf}\u115f\u1160\u2800]/gu, '').replace(/\s+/g, ' ').trim();
/** What is left of a name for somebody who only glances at it. Accents go too, but no Thai vowels. */
const glance = (text: string) => plain(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x00-\x7f]/gu, (letter) => TWINS.get(letter) ?? letter)
	.replace(/[I1|]/g, 'l').replace(/0/g, 'o').toLowerCase();

/** Is a place of this name in the list already, somewhere else? Differences that nobody would see don't count. */
export function namedLike(places: ReadonlyArray<Known>, name: string, url: string): boolean {
	const same = (known: string) => plain(known).toLocaleLowerCase() === plain(name).toLocaleLowerCase() || glance(known) === glance(name);
	return places.some((place) => place.url !== url
		// The name somebody gave it here, and the one it gives itself.
		&& [place.effectiveName, place.frontendMetadata?.displayName, place.launchPageBranding?.brandName].some((known) => !!known && same(known)));
}
