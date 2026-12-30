/**
 * Files on their way straight from one device to another: the lists the rail and the panel show.
 * What makes the connection is p2pFileTransfer.ts, which loads when the first one starts.
 */
import { writable } from 'svelte/store';

export type TransferStatus =
	/** Waits until another one is done. */
	| 'pending'
	| 'preparing'
	/** Offered: the other person has not answered yet. */
	| 'requesting'
	| 'connecting'
	| 'transferring'
	| 'paused'
	/** All of it has left; the other side has not said yet that it is there. */
	| 'verifying'
	| 'complete'
	| 'failed'
	| 'cancelled';

/** The one at the other end: the account ("user-2") and the name it goes by. */
export interface TransferPerson {
	id: string;
	name: string;
}

/** A sentence of the language files, for whoever shows it. */
export interface TransferNote {
	key: string;
	values?: Record<string, string>;
}

export interface FileTransfer {
	id: string;
	/** Empty while only the other device knows it. */
	fileName: string;
	fileSize: number;
	transferredBytes: number;
	person: TransferPerson;
	direction: 'send' | 'receive';
	progress: number; // 0-1
	status: TransferStatus;
	totalChunks: number;
	completedChunks: number;
	speedBytesPerSec?: number;
	/** What it waits for, or how it ended. */
	note?: TransferNote;
	/** What is being sent, for as long as it can be sent again: from the server and account it was sent from. */
	source?: { file: File; nameless: boolean; scope: string };
}

export interface IncomingFileOffer {
	id: string;
	person: TransferPerson;
	/** Empty when the sender's device tells it only once the two are connected. */
	fileName: string;
	fileSize: number;
	offer: RTCSessionDescriptionInit;
	/** Ways to reach the sender that came after the offer. */
	late: RTCIceCandidateInit[];
	/** The server and account it came to. */
	scope: string;
}

export interface TransferHistoryEntry {
	transfer: FileTransfer;
	completedAt: number;
}

export const activeTransfers = writable<FileTransfer[]>([]);
export const incomingFileOffers = writable<IncomingFileOffer[]>([]);
/** Completed, failed and cancelled ones, newest first. */
export const transferHistory = writable<TransferHistoryEntry[]>([]);
/** Which list the panel shows. What a person starts brings its own list forward. */
export const transfersTab = writable<'incoming' | 'active' | 'outgoing' | 'history' | 'settings'>('incoming');

/** It is over, one way or another: nothing changes it any more. */
export function isTerminalStatus(status: TransferStatus): boolean {
	return status === 'complete' || status === 'failed' || status === 'cancelled';
}

export function transferSize(bytes: number): string {
	if (bytes === 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	const val = bytes / Math.pow(1024, i);
	return `${val.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}
