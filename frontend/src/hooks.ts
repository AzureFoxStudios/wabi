import type { Reroute } from '@sveltejs/kit';
import { readShareLink } from '$lib/forumReferences';
import { pageAt } from '$lib/place';

/** A copied link is an address of the app itself: it starts as usual, then opens what the link names (`deepLink.ts`). */
export const reroute: Reroute = ({ url }) => (readShareLink(url) ? '/' : pageAt(url));
