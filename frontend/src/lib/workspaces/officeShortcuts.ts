/**
 * The keyboard shortcuts sheet (Ctrl+/ or ⋯ > Keyboard shortcuts), as data.
 *
 * Only keys that are really bound are listed, each verified in a browser or by a test when it was
 * added; when a binding changes, change it here too. `Mod` shows as Ctrl, or ⌘ on a Mac.
 */
export type OfficeTool = 'documents' | 'sheets' | 'present';
/** `id` names the sentence in the language files (office.keys.*); the English here is the same text, a test holds the two together. */
export interface ShortcutRow { keys: string; action: string; id?: string }
export interface ShortcutGroup { title: string; rows: ShortcutRow[]; id?: string }
/** Says a key of the language files. */
type Say = (key: string) => string;

const COMMON: ShortcutGroup = {
	id: 'everywhere',
	title: 'Everywhere in the editor',
	rows: [
		{ id: 'undo', keys: 'Mod+Z', action: 'Undo' },
		{ id: 'redo', keys: 'Mod+Y or Mod+Shift+Z', action: 'Redo' },
		{ id: 'save', keys: 'Mod+S', action: 'Save here, and say where the file is kept' },
		{ id: 'list', keys: 'Mod+/', action: 'Show or hide this list' }
	]
};

const SHEETS: ShortcutGroup[] = [
	{
		id: 'moving',
		title: 'Moving and selecting',
		rows: [
			{ id: 'move_cell', keys: 'Arrows', action: 'Move one cell' },
			{ id: 'down_up', keys: 'Enter / Shift+Enter', action: 'Move down / up' },
			{ id: 'right_left', keys: 'Tab / Shift+Tab', action: 'Move right / left' },
			{ id: 'edge', keys: 'Mod+Arrows', action: 'Jump to the edge of the data' },
			{ id: 'row_start', keys: 'Home / Mod+Home / Mod+End', action: 'Start of the row / A1 / last used cell' },
			{ id: 'screen', keys: 'PageUp / PageDown', action: 'One screen up / down' },
			{ id: 'extend', keys: 'Shift+Arrows', action: 'Extend the selection' },
			{ id: 'whole_column', keys: 'Mod+Space / Shift+Space', action: 'Select the column / row' },
			{ id: 'everything', keys: 'Mod+A', action: 'Select everything' },
			{ id: 'cell_menu', keys: 'Shift+F10 or the Menu key', action: 'Open the cell menu' }
		]
	},
	{
		id: 'editing',
		title: 'Editing',
		rows: [
			{ id: 'edit_cell', keys: 'Type, or F2', action: 'Edit the cell (F2 keeps the arrow keys in the text)' },
			{ id: 'save_move', keys: 'Enter / Tab while editing', action: 'Save and move' },
			{ id: 'cancel_edit', keys: 'Esc', action: 'Cancel the edit' },
			{ id: 'new_line', keys: 'Alt+Enter', action: 'New line inside the cell' },
			{ id: 'clear', keys: 'Delete', action: 'Clear the selected cells' },
			{ id: 'suggest', keys: '= then letters', action: 'Suggest functions; Tab accepts' },
			{ id: 'point', keys: 'Click or arrows after =, (, or a comma', action: 'Write a cell or range into the formula' },
			{ id: 'dollars', keys: 'F4', action: 'Cycle $A$1, A$1, $A1, A1 on the reference at the cursor' },
			{ id: 'add_up', keys: 'Alt+=', action: 'Add up the numbers above or to the left' },
			{ id: 'today', keys: 'Mod+;', action: "Today's date" }
		]
	},
	{
		id: 'format',
		title: 'Copy, fill and format',
		rows: [
			{ id: 'copy_cells', keys: 'Mod+C / Mod+X / Mod+V', action: 'Copy, cut, paste (formulas move their references)' },
			{ id: 'fill', keys: 'Mod+D / Mod+R', action: 'Fill down / right' },
			{ id: 'series', keys: 'Drag the corner handle', action: 'Fill a series or repeat a block' },
			{ id: 'bold_cells', keys: 'Mod+B / Mod+I / Mod+U', action: 'Bold, italic, underline' },
			{ id: 'number_look', keys: 'Mod+Shift+$ % ! # ~', action: 'Currency, percent, number, date, general' },
			{ id: 'find', keys: 'Mod+F / Mod+H', action: 'Find / find and replace' },
			{ id: 'print_sheet', keys: 'Mod+P', action: 'Print this sheet, or save it as a PDF' }
		]
	}
];

const DOCUMENTS: ShortcutGroup[] = [
	{
		id: 'writing',
		title: 'Writing',
		rows: [
			{ id: 'bold', keys: 'Mod+B / Mod+I', action: 'Bold, italic' },
			{ id: 'strike', keys: 'Mod+Shift+X / Mod+E', action: 'Strikethrough, inline code' },
			{ id: 'link', keys: 'Mod+K', action: 'Insert or edit a link' },
			{ id: 'heading', keys: 'Mod+Alt+1 / 2 / 3', action: 'Heading 1, 2, 3 (again to undo it)' },
			{ id: 'paragraph', keys: 'Mod+Alt+0 or Mod+Shift+N', action: 'Normal paragraph' },
			{ id: 'bullets', keys: 'Mod+Shift+L or Mod+Shift+8', action: 'Bulleted list' },
			{ id: 'numbers', keys: 'Mod+Shift+7', action: 'Numbered list' },
			{ id: 'tick', keys: 'Mod+Enter', action: 'Tick or untick a task' },
			{ id: 'indent', keys: 'Tab / Shift+Tab', action: 'Indent or outdent a list item or the selected lines' },
			{ id: 'list_on', keys: 'Enter in a list', action: 'Continue the list; on an empty item, end it' },
			{ id: 'insert', keys: '/ on an empty line', action: 'Insert menu' }
		]
	},
	{
		id: 'finding',
		title: 'Finding, pasting and printing',
		rows: [
			{ id: 'find', keys: 'Mod+F / Mod+H', action: 'Find / find and replace' },
			{ id: 'match', keys: 'Enter / Shift+Enter in Find', action: 'Next / previous match' },
			{ id: 'plain', keys: 'Mod+Shift+V', action: 'Paste as plain text' },
			{ id: 'print_text', keys: 'Mod+P', action: 'Print (title and text only)' }
		]
	}
];

const PRESENT: ShortcutGroup[] = [
	{
		id: 'on_slide',
		title: 'On the slide',
		rows: [
			{ id: 'next_object', keys: 'Tab / Shift+Tab', action: 'Move to the next / previous object' },
			{ id: 'all_objects', keys: 'Mod+A', action: 'Select all objects; Esc deselects' },
			{ id: 'add_object', keys: 'Shift+click or Mod+click', action: 'Add or remove an object from the selection' },
			{ id: 'box', keys: 'Drag on empty slide', action: 'Select everything the box encloses' },
			{ id: 'edit_object', keys: 'Enter or F2 on a text object', action: 'Edit its words on the slide; Esc to leave' },
			{ id: 'nudge', keys: 'Arrows / Shift+Arrows / Mod+Arrows', action: 'Nudge by 1% / 5% / 0.2%' },
			{ id: 'resize', keys: 'Alt+Arrows', action: 'Resize the object' },
			{ id: 'copy_objects', keys: 'Mod+C / Mod+X / Mod+V', action: 'Copy, cut, paste objects (one or several)' },
			{ id: 'double', keys: 'Mod+D', action: 'Duplicate the selected objects' },
			{ id: 'remove_objects', keys: 'Delete', action: 'Remove the selected objects' },
			{ id: 'free_move', keys: 'Hold Alt while dragging', action: 'Move without snapping to guides' }
		]
	},
	{
		id: 'slides',
		title: 'Slides',
		rows: [
			{ id: 'new_slide', keys: 'Mod+M', action: 'New slide after this one' },
			{ id: 'double_slide', keys: 'Mod+Shift+D', action: 'Duplicate the slide' },
			{ id: 'move_slide', keys: 'Mod+Up / Mod+Down', action: 'Move the slide up / down' },
			{ id: 'slide_ends', keys: 'Mod+Shift+Up / Mod+Shift+Down', action: 'Move the slide to the start / end' },
			{ id: 'remove_slide', keys: 'Delete in the slide strip', action: 'Remove the slide' }
		]
	},
	{
		id: 'presenting',
		title: 'Presenting',
		rows: [
			{ id: 'next_slide', keys: 'Right, Down, PageDown, Space, Enter or N', action: 'Next slide' },
			{ id: 'back_slide', keys: 'Left, Up, PageUp, Backspace or P', action: 'Previous slide' },
			{ id: 'to_slide', keys: 'A number, then Enter', action: 'Go to that slide' },
			{ id: 'first_last', keys: 'Home / End', action: 'First / last slide' },
			{ id: 'black', keys: 'B / W', action: 'Black / white screen' },
			{ id: 'full', keys: 'F', action: 'Full screen' },
			{ id: 'end', keys: 'Esc', action: 'End the show' }
		]
	}
];

const BY_TOOL: Record<OfficeTool, ShortcutGroup[]> = { sheets: SHEETS, documents: DOCUMENTS, present: PRESENT };

/** Keys described with words, not only with the names printed on them: these have a sentence of their own. */
export const WORDY = /\b(or|then|on|in|while|after|Type|Arrows|Space|Up|Down|Drag|number)\b/;

function mark(keys: string, mac: boolean): string {
	return mac ? keys.replaceAll('Mod', '⌘').replaceAll('Alt', 'Option') : keys.replaceAll('Mod', 'Ctrl');
}

export function shortcutsFor(tool: OfficeTool, mac: boolean, say?: Say): ShortcutGroup[] {
	const keysOf = (row: ShortcutRow) => (say && WORDY.test(row.keys) ? say(`office.keys.press.${row.id}`) : row.keys);
	return [...BY_TOOL[tool], COMMON].map((group) => ({
		id: group.id,
		title: say ? say(`office.keys.title.${group.id}`) : group.title,
		rows: group.rows.map((row) => ({ id: row.id, keys: mark(keysOf(row), mac), action: say ? say(`office.keys.does.${row.id}`) : row.action }))
	}));
}
