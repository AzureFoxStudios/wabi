import { getAuthToken } from '../authSession';
import { createChannelMembership } from '../channelMembership';
import { fetchWithTimeout, getApiBase } from './utils';
import { captureGroupAccess } from '../groupAccess';
import { connected } from '../socketConnectionState';

let line = 0;
connected.subscribe((on) => { if (!on) line += 1; });

const membership = createChannelMembership({
	server: getApiBase,
	token: getAuthToken,
	fetch: fetchWithTimeout,
	access: captureGroupAccess,
	line: () => line
});

export const ensureChannelMembership = membership.ensure;
export const channelJoinSettled = membership.settled;
export const fetchChannel = membership.fetchChannel;
