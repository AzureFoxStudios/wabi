/**
 * Places `mediaSinks.guard.test.ts` finds that need no change, each with the
 * reason. `where` is the start of the line the test prints.
 */
const api = 'An API address that carries a sign-in token, not a file.';

export const ALLOWED: { where: string; why: string }[] = [
	{ where: 'lib/api/communityEntryPoints.ts load', why: api },
	{ where: 'lib/communityRoster.ts load', why: api },
	{ where: 'lib/whiteboard/boardRenderer.ts load', why: 'Only board files under /api/whiteboard, with the sign-in token; other pictures go through shownUrl.' },
	{ where: 'lib/addons/server-map/map/MapViewportDetails.svelte markup', why: 'MapWorkspace resolves it with resolvePlaceAssetUrl.' },
	{ where: 'lib/components/map/MapViewportDetails.svelte markup', why: 'MapWorkspace resolves it with resolvePlaceAssetUrl.' },
	{ where: 'lib/components/CallsPanel.svelte markup: person.picture', why: 'The list it is taken from is built with mediaUrl.' },
	{ where: 'lib/components/VoiceView.svelte markup: person.picture', why: 'The list it is taken from is built with mediaUrl.' },
	{ where: 'lib/components/admin/FrontendMetadataPanel.svelte markup: source', why: 'Set just above with resolveFrontendMetadataAssetUrl.' },
	{ where: 'lib/components/ProfileMedia.svelte image: src', why: 'Every caller passes mediaUrl; it asks for a new link itself when one is refused.' },
	{ where: 'lib/components/plugins/model-loader.worker.ts load: src', why: 'ModelViewer3D signs the address before it starts the worker.' },
	{ where: 'lib/components/message/MessageFileContent.svelte markup: plainFileUrl', why: 'The model viewer remembers a file by its plain address and signs it when it loads.' },
	{ where: 'lib/components/login/LaunchPanel.svelte markup', why: 'The banner of the server, which is public before sign-in.' },
	{ where: 'lib/components/ProfileArtExamples.svelte', why: 'Pictures that come with the app.' },
	{ where: 'lib/components/ZipPreviewPanel.svelte markup', why: 'A blob: address of a picture already unpacked here.' },
	{ where: 'lib/payments/PaymentIntentCard.svelte markup', why: 'A QR picture from a payment provider, not a stored file.' },
	{ where: 'lib/payments/paymentSheetActions.ts load', why: 'A QR picture from a payment provider, not a stored file.' }
];
