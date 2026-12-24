/** The three answers to "who may offer you a file directly", as the server spells them. */
export const FILE_OFFER_CHOICES = ['anybody', 'friends', 'nobody'] as const;
export type FileOfferChoice = (typeof FILE_OFFER_CHOICES)[number];

/** The choice in a server answer; null for anything this app does not know, never a guess. */
export function readFileOfferChoice(answer: unknown): FileOfferChoice | null {
	const value = (answer as { allowFrom?: unknown } | null)?.allowFrom;
	return FILE_OFFER_CHOICES.find((choice) => choice === value) ?? null;
}
