/**
 * Community blueprints: a written plan of folders, rooms, roles and who may open what. The form here,
 * a file and any AI all end in the same JSON, which the server checks, shows and builds
 * (`/api/server-center/community-setup`). Nothing in this file decides anything: it only writes a plan.
 *
 * The form knows groups, sub-groups and circles. A school, a company and a club fill in the same fields.
 */

export const BLUEPRINT_VERSION = 1;
export type RoomKind = 'folder' | 'text' | 'voice' | 'announcement' | 'forum' | 'wiki' | 'gallery' | 'planning';
export const ROOM_KINDS: readonly RoomKind[] = ['folder', 'text', 'voice', 'announcement', 'forum', 'wiki', 'gallery', 'planning'];
export type Access = { who: 'everyone' | 'members' | 'moderators' | 'admins' } | { who: 'role'; role: string } | { who: 'role'; roles: string[] };

/** The roles a room asks for. One of them is enough. Plans from before name one as `role`. */
export function accessRoles(access: Access | undefined): string[] {
	if (!access || access.who !== 'role') return [];
	if ('roles' in access && Array.isArray(access.roles)) return access.roles;
	if ('role' in access && access.role) return [access.role];
	return [];
}

/** One role keeps the old writing; several are a list. */
export function roleAccess(roles: string[]): Access {
	return roles.length === 1 ? { who: 'role', role: roles[0] } : { who: 'role', roles };
}

export interface BlueprintRole {
	key: string;
	name: string;
	description?: string;
	selfAssignable?: boolean;
	hidden?: boolean;
}
export interface BlueprintRoom {
	key: string;
	kind: RoomKind;
	name: string;
	description?: string;
	parent?: string;
	access?: Access;
}
export interface Blueprint {
	version: number;
	name: string;
	description?: string;
	/** New members are told that staff still give them a role, and admins see who has none. */
	newMembersWait?: boolean;
	roles: BlueprintRole[];
	rooms: BlueprintRoom[];
}

export interface FormRoom {
	name: string;
	kind: Exclude<RoomKind, 'folder'>;
}
export interface CommunityForm {
	name: string;
	/** Rooms every member opens. */
	sharedRooms: FormRoom[];
	/** The role of the people who run things day to day; it opens the team rooms and nothing else. Empty: none. */
	teamName: string;
	teamRooms: FormRoom[];
	/** Departments, school years, projects. */
	groups: string[];
	/** 0: the rooms stand in the group itself. */
	subgroups: number;
	/** `{group}` and `{n}` are filled in. */
	subgroupName: string;
	/** Made once for every sub-group, or for every group without sub-groups. */
	groupRooms: FormRoom[];
	/** Clubs, committees: people from any group, one role and one room each. */
	circlesFolder: string;
	circles: string[];
}

export function emptyForm(): CommunityForm {
	return {
		name: '', sharedRooms: [{ name: 'Announcements', kind: 'announcement' }, { name: 'General', kind: 'text' }],
		teamName: '', teamRooms: [], groups: [], subgroups: 0, subgroupName: '{group}/{n}',
		groupRooms: [{ name: 'General', kind: 'text' }], circlesFolder: 'Groups', circles: []
	};
}

const filled = (names: string[]) => names.map((name) => name.trim()).filter(Boolean);
const namedRooms = (rooms: FormRoom[]) => rooms.map((room) => ({ ...room, name: room.name.trim() })).filter((room) => room.name);

/**
 * The same form gives the same blueprint, down to the keys. Keys count places instead of spelling
 * names, so any language works. Roles that open rooms are given by staff and hidden from the others.
 */
export function blueprintFromForm(form: CommunityForm): Blueprint {
	const roles: BlueprintRole[] = [];
	const rooms: BlueprintRoom[] = [];
	const inside = (parent: string, list: FormRoom[]) =>
		namedRooms(list).forEach((room, at) => rooms.push({ key: `${parent}-r${at + 1}`, kind: room.kind, name: room.name, parent }));
	const opener = (key: string, name: string): Access => {
		roles.push({ key, name, selfAssignable: false, hidden: true });
		return { who: 'role', role: key };
	};

	namedRooms(form.sharedRooms).forEach((room, at) =>
		rooms.push({ key: `shared-r${at + 1}`, kind: room.kind, name: room.name, access: { who: 'members' } }));

	const team = form.teamName.trim();
	if (team) {
		rooms.push({ key: 'team', kind: 'folder', name: team, access: opener('team', team) });
		inside('team', form.teamRooms);
	}

	const each = Math.max(0, Math.floor(Number(form.subgroups) || 0));
	filled(form.groups).forEach((group, g) => {
		const key = `g${g + 1}`;
		if (!each) {
			rooms.push({ key, kind: 'folder', name: group, access: opener(key, group) });
			inside(key, form.groupRooms);
			return;
		}
		rooms.push({ key, kind: 'folder', name: group, access: { who: 'members' } });
		for (let n = 1; n <= each; n++) {
			const sub = `${key}-s${n}`;
			const name = form.subgroupName.replaceAll('{group}', group).replaceAll('{n}', String(n)).trim();
			rooms.push({ key: sub, kind: 'folder', name, parent: key, access: opener(sub, name) });
			inside(sub, form.groupRooms);
		}
	});

	const circles = filled(form.circles);
	if (circles.length) {
		rooms.push({ key: 'circles', kind: 'folder', name: form.circlesFolder.trim() || 'Groups', access: { who: 'members' } });
		circles.forEach((circle, at) => {
			const key = `c${at + 1}`;
			rooms.push({ key, kind: 'text', name: circle, parent: 'circles', access: opener(key, circle) });
		});
	}
	// Where everybody belongs to a group, somebody without one is still to be put in.
	const wait = filled(form.groups).length > 0 ? { newMembersWait: true } : {};
	return { version: BLUEPRINT_VERSION, name: form.name.trim(), ...wait, roles, rooms };
}

/** Filled-in forms to start from. Only words: each goes through the same form as an empty one. */
export const FORM_EXAMPLES: Record<'school' | 'business' | 'community', CommunityForm> = {
	school: {
		name: 'Middle school',
		sharedRooms: [{ name: 'School announcements', kind: 'announcement' }, { name: 'School wiki', kind: 'wiki' }],
		teamName: 'Teachers', teamRooms: [{ name: 'Staff room', kind: 'text' }, { name: 'Lesson planning', kind: 'planning' }],
		groups: ['M1', 'M2', 'M3'], subgroups: 6, subgroupName: '{group}/{n}',
		groupRooms: [{ name: 'English', kind: 'text' }, { name: 'Math', kind: 'text' }, { name: 'Science', kind: 'text' }, { name: 'Homework', kind: 'forum' }],
		circlesFolder: 'Clubs', circles: ['Art club', 'Football club']
	},
	business: {
		name: 'Small business',
		sharedRooms: [{ name: 'News', kind: 'announcement' }, { name: 'Everyone', kind: 'text' }, { name: 'How we work', kind: 'wiki' }],
		teamName: 'Managers', teamRooms: [{ name: 'Managers', kind: 'text' }, { name: 'Plans', kind: 'planning' }],
		groups: ['Sales', 'Workshop', 'Office'], subgroups: 0, subgroupName: '{group}/{n}',
		groupRooms: [{ name: 'Chat', kind: 'text' }, { name: 'Jobs', kind: 'planning' }],
		circlesFolder: 'Projects', circles: []
	},
	community: {
		name: 'Community',
		sharedRooms: [{ name: 'Announcements', kind: 'announcement' }, { name: 'General', kind: 'text' }, { name: 'Voice', kind: 'voice' }, { name: 'Gallery', kind: 'gallery' }],
		teamName: 'Helpers', teamRooms: [{ name: 'Helpers', kind: 'text' }],
		groups: [], subgroups: 0, subgroupName: '{group}/{n}', groupRooms: [],
		circlesFolder: 'Interests', circles: ['Games', 'Drawing', 'Music']
	}
};

/**
 * What to paste into any AI so that it answers with a blueprint. It carries the owner's description and
 * nothing of the server: no member, no room, no address.
 */
export function blueprintPrompt(description: string): string {
	return `Write a community blueprint for the chat server Wabi. Answer with one JSON object and nothing else.

Format, version ${BLUEPRINT_VERSION}. Use only these fields:
{
  "version": ${BLUEPRINT_VERSION},
  "name": "short name of the plan",
  "newMembersWait": true,
  "roles": [{ "key": "a-z 0-9 and -", "name": "up to 40 characters", "description": "optional", "selfAssignable": false, "hidden": true }],
  "rooms": [{ "key": "a-z 0-9 and -", "kind": "${ROOM_KINDS.join(' | ')}", "name": "up to 80 characters", "description": "optional", "parent": "key of a folder, or left out", "access": { "who": "everyone | members | moderators | admins" } or { "who": "role", "role": "key of a role" } or { "who": "role", "roles": ["key of a role", "another"] } }]
}

Rules:
- Every key is used once among the roles and once among the rooms.
- "access" is needed on everything at the top level. Inside a folder it may be left out; the room then has the same access as its folder.
- A room may ask for several roles; holding one of them is enough. Name each role once, and at most 64. When two kinds of people share a private room, either list both roles or make one role for that room and let both hold it.
- "moderators" and "admins" have power over the whole server. Never use them for people who lead one group only, such as a teacher or a team lead.
- Only moderators, admins and the owner can post in an "announcement" room.
- "hidden": true keeps a role's name and holders between its holders and staff. Use it for classes and teams. "selfAssignable": true lets every member take the role; then "hidden" must be false.
- "folder" is the only kind that can hold others, at most 4 folders deep.
- "newMembersWait": true when everybody belongs in a group that staff put them in, as in a school or a company. New members are then told to wait for it. Leave it out for an open community.
- Do not write names of real people anywhere.

The community:
${description.trim()}
`;
}

/** The JSON in an AI's answer or a file: whole, or inside a code block. Throws words for the owner. */
export function readBlueprintText(text: string): unknown {
	const block = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(text);
	const source = (block ? block[1] : text).trim();
	if (!source) throw new Error('empty');
	const value: unknown = JSON.parse(source);
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not_an_object');
	return value;
}
