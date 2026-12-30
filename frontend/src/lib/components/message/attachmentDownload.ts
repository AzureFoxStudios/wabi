import type { AttachmentEncryptionMeta } from '../../../../../packages/wabi-protocol/src';

export interface DownloadTools {
	fetchBlob: (url: string) => Promise<Blob>;
	decrypt: (blob: Blob, encryption: AttachmentEncryptionMeta) => Promise<Blob>;
	save: (blob: Blob, name: string) => void;
	/** Tells the person; the words by their key in the language files. */
	say: (key: string) => void;
}

/** Saves one file of a message. It never throws: a file that does not come says so, and the next one still does. */
export async function saveAttachment(
	file: { fileUrl: string; fileName: string; attachmentEncryption?: AttachmentEncryptionMeta },
	tools: DownloadTools
): Promise<void> {
	let problem = 'lore_channel.download_failed';
	try {
		let blob = await tools.fetchBlob(file.fileUrl);
		if (file.attachmentEncryption) {
			problem = 'messages.errors.decrypt_failed';
			blob = await tools.decrypt(blob, file.attachmentEncryption);
		}
		tools.save(blob, file.fileName);
	} catch (error) {
		console.error('A file was not saved:', error);
		tools.say(problem);
	}
}

/** Hands a file to the browser's own downloads. */
export function saveBlob(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	document.body.appendChild(link);
	link.click();
	link.remove();
	// Some browsers begin to read it only after a while.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
