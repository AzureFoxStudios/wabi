/**
 * Files on their way straight from one device to another: the lists the rail and the panel show.
 * What makes the connection is p2pFileTransfer.ts, which loads when the first one starts.
 */
import { writable } from 'svelte/store';

export type TransferStatus =
	| 'pending'
	| 'connecting'
	| 'preparing'
	| 'hashing'
	| 'requesting'
	| 'transferring'
	| 'paused'
	| 'resuming'
	| 'verifying'
	| 'complete'
	| 'failed'
	| 'cancelled';

export interface FileTransfer {
	id: string;
	fileName: string;
	fileSize: number;
	transferredBytes: number;
	senderId: string;
	receiverId: string;
	direction: 'send' | 'receive';
	progress: number; // 0-1
	status: TransferStatus;
	chunkSize: number;
	totalChunks: number;
	completedChunks: number;
	speedBytesPerSec?: number;
	errorMessage?: string;
}

export interface IncomingFileOffer {
	transferId: string;
	senderId: string;
	senderUsername: string;
	fileName: string;
	fileSize: number;
	offer: RTCSessionDescriptionInit;
}

export interface TransferHistoryEntry {
	transfer: FileTransfer;
	completedAt: number;
}

export const activeTransfers = writable<FileTransfer[]>([]);
export const incomingFileOffers = writable<IncomingFileOffer[]>([]);
/** Completed, failed and cancelled ones, newest first. */
export const transferHistory = writable<TransferHistoryEntry[]>([]);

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
