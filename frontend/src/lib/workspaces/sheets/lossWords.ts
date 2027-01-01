/** The words for what stays behind. Apart from finding it, which takes the whole code for files along. */

/** One thing that stays behind: how often, or where. */
export interface Loss { what: keyof typeof LOSSES; count?: number; where?: string }
export const LOSSES = {
	charts: 'office.sheets.loss_charts', pictures: 'office.sheets.loss_pictures', pivots: 'office.sheets.loss_pivots', notes: 'office.sheets.loss_notes', choices: 'office.sheets.loss_choices',
	links: 'office.sheets.loss_links', outside: 'office.sheets.loss_outside', results: 'office.sheets.loss_results', texts: 'office.sheets.loss_texts', ranges: 'office.sheets.loss_ranges', colors: 'office.sheets.loss_colors',
	arrays: 'office.sheets.loss_arrays', elsewhere: 'office.sheets.loss_elsewhere', apart: 'office.sheets.loss_apart', unmerged: 'office.sheets.loss_unmerged', formats: 'office.sheets.loss_formats', controls: 'office.sheets.loss_controls', groups: 'office.sheets.loss_groups', view: 'office.sheets.loss_view', widths: 'office.sheets.loss_widths',
	names: 'office.sheets.loss_names', tables: 'office.sheets.loss_tables', fonts: 'office.sheets.loss_fonts', lines: 'office.sheets.loss_lines', other: 'office.sheets.loss_other', rich: 'office.sheets.loss_rich',
	heights: 'office.sheets.loss_heights', hidden: 'office.sheets.loss_hidden', panes: 'office.sheets.loss_panes', filters: 'office.sheets.loss_filters', locks: 'office.sheets.loss_locks', print: 'office.sheets.loss_print',
	otherSheets: 'office.sheets.loss_other_sheets', formulas: 'office.sheets.loss_formulas', looks: 'office.sheets.loss_looks', merges: 'office.sheets.loss_merges', rules: 'office.sheets.loss_rules', ownCharts: 'office.sheets.loss_own_charts', comments: 'office.sheets.loss_comments', protections: 'office.sheets.loss_protections', sheetNames: 'office.sheets.loss_sheet_names'
} as const;
