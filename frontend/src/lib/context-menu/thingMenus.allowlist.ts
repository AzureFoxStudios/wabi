/**
 * Lists `thingMenus.guard.test.ts` finds that need no menu, each with the reason. `where` is the line
 * the test prints. "Later" is a debt, not a reason: such a list is a thing and still gets its menu.
 */
const goes = 'Only moves within the same page or screen: there is nothing to do with the row itself.';
const outside = 'A plain link out of Wabi: the browser’s own menu opens it in a tab and copies it.';
const later = 'Later: a thing without a menu yet.';

export const NO_MENU: { where: string; why: string }[] = [
	{ where: 'lib/components/AdminCenterStage.svelte: sections', why: goes },
	{ where: 'lib/components/CallControls.svelte: cameras', why: 'Rows of an open menu: a camera to pick.' },
	{ where: 'lib/components/CallControls.svelte: devices.audioin', why: 'Rows of an open menu: a microphone to pick.' },
	{ where: 'lib/components/CallControls.svelte: devices.audioout', why: 'Rows of an open menu: a speaker to pick.' },
	{ where: 'lib/components/CreateDMModal.svelte: filteredUsers', why: 'Picks who a new chat is with; the person has their menu in the list of people.' },
	{ where: 'lib/components/DesktopTitlebar.svelte: recentServers', why: 'A row of an open menu.' },
	{ where: 'lib/components/EmojiPicker.svelte: headings', why: goes },
	{ where: 'lib/components/FilesWorkspace.svelte: trail.tail', why: goes },
	{ where: 'lib/components/GalleryLightbox.svelte: feedbackList', why: later },
	{ where: 'lib/components/JumpPalette.svelte: section.results', why: 'A search that closes by itself: it goes to the thing, and the thing has its menu there.' },
	{ where: 'lib/components/LoreChannel.svelte: fileHistory', why: 'Old versions of the open file, each with its own buttons beside it.' },
	{ where: 'lib/components/ModelViewportTab.svelte: $modelViewportHistory', why: later },
	{ where: 'lib/components/PinnedMessagesModal.svelte: pinnedMessages', why: later },
	{ where: 'lib/components/ProfileArtExamples.svelte: PROFILE_ART_EXAMPLES', why: 'Examples that come with the app, nobody’s files.' },
	{ where: 'lib/components/ProjectWorkspace.svelte: pages', why: goes },
	{ where: 'lib/components/ReaderTabImpl.svelte: bookmarks', why: goes },
	{ where: 'lib/components/ReaderTabImpl.svelte: codeBlocks', why: goes },
	{ where: 'lib/components/ReaderTabImpl.svelte: notes', why: goes },
	{ where: 'lib/components/ReaderTabImpl.svelte: outline', why: goes },
	{ where: 'lib/components/ReceptionBoard.svelte: guidedRooms.filter(room => opensWith(room).includes(role.id))', why: later },
	{ where: 'lib/components/SurfaceToolbar.svelte: pills', why: goes },
	{ where: 'lib/components/UserPopoutImpl.svelte: connectionRows', why: outside },
	{ where: 'lib/components/WikiChannel.svelte: ancestorCrumbs', why: goes },
	{ where: 'lib/components/WikiChannel.svelte: entries', why: goes },
	{ where: 'lib/components/WikiChannel.svelte: entry.children', why: goes },
	{ where: 'lib/components/WikiChannel.svelte: newPageCrumbs', why: goes },
	{ where: 'lib/components/WikiChannel.svelte: sources', why: outside },
	{ where: 'lib/components/WorkspaceViewBar.svelte: SIDE_PANELS', why: goes },
	{ where: 'lib/components/admin/OwnerSetupWalkthrough.svelte: parts', why: goes },
	{ where: 'lib/components/business/KanbanBoardColumns.svelte: lanes', why: goes },
	{ where: 'lib/components/business/ProjectWorkroom.svelte: data.yourComputer.sessions', why: outside },
	{ where: 'lib/components/changes/ChangeNoteList.svelte: note.prs', why: outside },
	{ where: 'lib/components/chat/ChatHeader.svelte: pinned', why: later },
	{ where: 'lib/components/lore/LoreCommitLog.svelte: changed', why: 'What one version changed: the row shows the change beside it, the file itself is in Files.' },
	{ where: 'lib/components/lore/LoreProjectWorkspace.svelte: SECTIONS', why: goes },
	{ where: 'lib/components/message/MessageFileContent.svelte: (allFilesShown ? message.files : message.files.slice(0, 4))', why: later },
	{ where: 'lib/components/message/RemoteMediaGate.svelte: urls', why: outside },
	{ where: 'lib/components/profile/ProfileBlock.svelte: links', why: outside },
	{ where: 'lib/components/settings/SettingsParts.svelte: parts', why: goes },
	{ where: 'lib/flow/FlowDay.svelte: visits', why: goes },
	{ where: 'lib/flow/FlowMaker.svelte: mistakes.slice(0, 6)', why: goes },
	{ where: 'lib/games/GamesWorkspace.svelte: draft', why: 'The row unfolds its own settings; the shelf on the profile has the menu.' },
	{ where: 'lib/workspaces/DocumentsWorkspace.svelte: entry.children', why: goes },
	{ where: 'lib/workspaces/DocumentsWorkspace.svelte: outline', why: goes },
	{ where: 'routes/(app)/host/+page.svelte: others', why: 'Before anybody is signed in: one row, one thing to do.' },
	{ where: 'lib/components/ComputerChats.svelte: group.chats', why: 'A chat on the own computer: opening it is all there is to do in the list, writing happens in the chat.' },
	{ where: 'routes/(app)/opening/+page.svelte: $savedServers', why: 'Before anybody is signed in: one row, one thing to do.' }
];
