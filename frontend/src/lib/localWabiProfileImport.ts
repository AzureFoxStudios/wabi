import type { User } from '$lib/socket';
import { get } from 'svelte/store';
import { brandName } from './branding';
import { currentUser } from './socket';
import { saveProfilePatch } from './profileSave';
import {
	getLocalWabiAccountByKey,
	getLocalWabiAccountDisplayLabel,
	getLocalWabiAccountKey,
	type LocalWabiAccountRecord
} from './localWabiAccounts';
import { getServerUrl } from './serverUrl';

export interface LocalWabiProfileImportSelection {
	displayName: boolean;
	profilePicture: boolean;
}

type ImportedField = 'displayName' | 'profilePicture';

export interface LocalWabiProfileImportPreview {
	source: LocalWabiAccountRecord;
	sourceLabel: string;
	targetKey: string;
	importableFields: ImportedField[];
	canImport: boolean;
}

export interface LocalWabiProfileImportResult {
	success: boolean;
	importedFields: ImportedField[];
	skippedFields: ImportedField[];
	errors: string[];
}

export const DEFAULT_LOCAL_WABI_PROFILE_IMPORT_SELECTION: LocalWabiProfileImportSelection = {
	displayName: true,
	profilePicture: true
};

async function updateProfileAsync(
	patch: { username?: string; profilePicture?: string }
): Promise<{ success: boolean; error?: string }> {
	try { await saveProfilePatch(patch); return { success: true }; }
	catch (error) { return { success: false, error: error instanceof Error ? error.message : 'The profile save could not be confirmed.' }; }
}

export function getLocalWabiProfileImportPreview(
	sourceAccountKey: string | null | undefined,
	targetUser?: Pick<User, 'dbUserId' | 'username' | 'profilePicture'> | null
): LocalWabiProfileImportPreview | null {
	const source = getLocalWabiAccountByKey(sourceAccountKey);
	const resolvedTargetUser = targetUser || get(currentUser);
	const targetKey = getLocalWabiAccountKey(resolvedTargetUser, getServerUrl());
	if (!source || !resolvedTargetUser?.dbUserId || !targetKey || source.key === targetKey) return null;

	const importableFields: ImportedField[] = [];
	const nextDisplayName = source.usernameSnapshot?.trim() || '';
	if (nextDisplayName && nextDisplayName !== (resolvedTargetUser.username || '').trim()) {
		importableFields.push('displayName');
	}
	const nextProfilePicture = source.profilePictureSnapshot?.trim() || '';
	if (
		nextProfilePicture &&
		nextProfilePicture !== (resolvedTargetUser.profilePicture || '').trim()
	) {
		importableFields.push('profilePicture');
	}

	return {
		source,
		sourceLabel: getLocalWabiAccountDisplayLabel(source),
		targetKey,
		importableFields,
		canImport: importableFields.length > 0
	};
}

/** "display name and profile picture", in the person's language. */
export function importedFieldWords(fields: readonly ImportedField[], t: (key: string) => string, locale?: string | null): string {
	const words = fields.map((field) => t(field === 'displayName' ? 'profile_settings.copied_name' : 'profile_settings.copied_picture'));
	return new Intl.ListFormat(locale || undefined, { type: 'conjunction' }).format(words);
}

export async function applyLocalWabiProfileImport(
	sourceAccountKey: string | null | undefined,
	selection: LocalWabiProfileImportSelection = DEFAULT_LOCAL_WABI_PROFILE_IMPORT_SELECTION
): Promise<LocalWabiProfileImportResult> {
	const preview = getLocalWabiProfileImportPreview(sourceAccountKey);
	if (!preview) {
		return {
			success: false,
			importedFields: [],
			skippedFields: [],
			errors: [`No valid local ${brandName} account is available to import from.`]
		};
	}

	const result: LocalWabiProfileImportResult = {
		success: true,
		importedFields: [],
		skippedFields: [],
		errors: []
	};

	if (selection.displayName) {
		if (preview.importableFields.includes('displayName')) {
			const response = await updateProfileAsync({ username: preview.source.usernameSnapshot || undefined });
			if (response.success) {
				result.importedFields.push('displayName');
			} else {
				result.success = false;
				result.errors.push(response.error || 'Failed to import display name.');
			}
		} else {
			result.skippedFields.push('displayName');
		}
	}

	if (selection.profilePicture) {
		if (preview.importableFields.includes('profilePicture')) {
			try {
				// Only here: the sign-in page reads this file too, and would bring along all that a picture needs on its way out.
				const { importProfilePictureToCurrentServer } = await import('./profilePictureUpload');
				const uploadedProfilePictureUrl = await importProfilePictureToCurrentServer(
					preview.source.profilePictureSnapshot || '',
					preview.source.serverUrl
				);
				const response = await updateProfileAsync({
					profilePicture: uploadedProfilePictureUrl
				});
				if (response.success) {
					result.importedFields.push('profilePicture');
				} else {
					result.success = false;
					result.errors.push(response.error || 'Failed to import profile picture.');
				}
			} catch (error) {
				result.success = false;
				result.errors.push(
					error instanceof Error ? error.message : 'Failed to import profile picture.'
				);
			}
		} else {
			result.skippedFields.push('profilePicture');
		}
	}

	if (result.importedFields.length === 0 && result.errors.length === 0) {
		result.success = false;
		result.errors.push('Nothing new was available to import from that account.');
	}

	return result;
}
