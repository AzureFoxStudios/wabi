/// <reference lib="webworker" />
import { calculate } from './calculate';
import type { WorkbookSnapshot } from './formula';
import { importBook, exportBook } from './fileAdapter';
import type { FileBook } from './fileSnapshot';
import { Told } from './told';
export type { Exported, ImportedCell, ImportedSheet, ImportedWorkbook } from './fileAdapter';

type Operation =
    | { id: number; type: 'calculate'; payload: WorkbookSnapshot }
    | { id: number; type: 'import'; payload: { buffer: ArrayBuffer; name: string; delimiter?: string } }
    | { id: number; type: 'export'; payload: { book: FileBook; format: string; activeId: string; original?: ArrayBuffer } };

self.onmessage = async (event: MessageEvent<Operation>) => {
    const message = event.data;
    try {
        if (message.type === 'calculate') postMessage({ id: message.id, result: calculate(message.payload) });
        else if (message.type === 'import') postMessage({ id: message.id, result: await importBook(message.payload.buffer, message.payload.name, message.payload.delimiter) });
        else if (message.type === 'export') {
            const { book, format, activeId, original } = message.payload, result = await exportBook(book, format, activeId, original);
            postMessage({ id: message.id, result }, [result.bytes]);
        } else throw new Error('Unknown spreadsheet operation');
    } catch (error) {
        postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error), ...(error instanceof Told ? { key: error.key, values: error.values } : {}) });
    }
};
