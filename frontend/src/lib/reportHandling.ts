/**
 * Whether the inbox shows the buttons that take, resolve, dismiss or act on a report. The server says
 * so per person (`youMayHandleReports`); a role word is never used to guess. An older server does not
 * say it, and then the buttons stay, because the server decides on every click anyway. A report the
 * server marks as about the reader's own message never has them.
 */
export function caseControlsShown(report: { aboutYou?: boolean }, youMayHandleReports?: boolean): boolean {
	return report.aboutYou !== true && youMayHandleReports !== false;
}
