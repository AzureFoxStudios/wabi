import { error } from '@sveltejs/kit';
import { pageAt } from '$lib/place';

/** The opening page reads the address the server stamped into the HTML, which only the browser has. */
export const ssr = false;

export function load() {
	// Only the configured root mapping selects this page. Without a community address of its own, or
	// when somebody types /opening directly, it is not a page of this server.
	if (pageAt(window.location) !== '/opening') error(404, 'Not found');
}
