import type { SpatialPosition } from '$lib/audio/spatialEngine';

export function hashString(value: string): number {
	let hash = 0;
	for (let i = 0; i < value.length; i += 1) {
		hash = value.charCodeAt(i) + ((hash << 5) - hash);
	}
	return Math.abs(hash);
}

export function formatRecordingElapsed(elapsedMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
	}
	return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function debugSeatStyle(position: SpatialPosition): string {
	const left = clamp(50 + (position.x / 4) * 42, 8, 92);
	const top = clamp(50 + (position.z / 4) * 42, 8, 92);
	return `left:${left}%; top:${top}%;`;
}

export function formatRecordingPresenceCopy(
	participants: Array<{ userId: string; username?: string }>,
	selfStableId: string | null
): string {
	if (participants.length === 0) return '';
	const labels = participants.map((participant) =>
		selfStableId && participant.userId === selfStableId ? 'You' : (participant.username || participant.userId)
	);
	if (labels.length === 1) {
		return `${labels[0]} ${labels[0] === 'You' ? 'are' : 'is'} recording. Everyone in this call can see it.`;
	}
	if (labels.length === 2) {
		return `${labels[0]} and ${labels[1]} are recording.`;
	}
	return `${labels[0]}, ${labels[1]}, and ${labels.length - 2} more are recording.`;
}
