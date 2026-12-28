export function executeChatCommand(
	commandText: string,
	context: Record<string, any>
): boolean {
	const onExecuteCommand: ((cmd: string) => Promise<void>) | undefined = context.onExecuteCommand;
	const trimmed = commandText.trim();
	if (!trimmed.startsWith('/')) return false;
	const parts = trimmed.slice(1).split(/\s+/);
	const cmd = parts[0].toLowerCase();
	switch (cmd) {
		case 'pay':
		case 'payment': {
			const amount = parts[1] || '';
			const description = parts.slice(2).join(' ') || '';
			context.onOpenPaymentSheet?.({ amountInput: amount, description });
			return true;
		}
		case 'delete':
		case 'deletemode': {
			context.onToggleDeletionMode?.();
			return true;
		}
		default:
			if (onExecuteCommand) { void onExecuteCommand(trimmed); } else { console.warn("[Command] No onExecuteCommand handler"); }
			return true;
	}
}
