import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { writable } from 'svelte/store';

const socket = writable<EventEmitter | null>(null);
mock.module('$lib/socket', () => ({ socket }));
const { onServerEvent } = await import('./serverEvent');

test('an event is heard over every connection that comes, and never over one that is gone', () => {
	const heard: unknown[] = [];
	const [first, second] = [new EventEmitter(), new EventEmitter()];
	const stop = onServerEvent('room-changed', (payload) => heard.push(payload));
	socket.set(first);
	first.emit('room-changed', 1);
	socket.set(null);
	socket.set(second);
	first.emit('room-changed', 'too late');
	second.emit('room-changed', 2);
	stop();
	second.emit('room-changed', 'not any more');
	expect(heard).toEqual([1, 2]);
});

test('the channel header hears of a new privacy rule also after a reconnect. A new lifetime comes with the row of its room', () => {
	const header = readFileSync(new URL('components/chat/ChatHeader.svelte', import.meta.url), 'utf8');
	for (const part of ["onServerEvent('privacy-policy-updated'", 'roomRetention(channel)']) expect(header).toContain(part);
	expect(header).not.toMatch(/\?\.on\('/);
});
