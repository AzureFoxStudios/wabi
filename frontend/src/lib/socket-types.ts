import type {
  AttachmentEncryptionMeta,
  AttachmentStorageMeta,
  ChannelView as ProtocolChannelView,
  FileAttachment as ProtocolFileAttachment,
  MessageEntity as ProtocolMessageEntity,
  MessageView as ProtocolMessageView,
  SmallCopyMeta,
  UserView as ProtocolUserView,
  VoiceChannelSettings as ProtocolVoiceChannelSettings
} from '../../../packages/wabi-protocol/src/index';
import type { ProfilePageHint } from './profilePage/model';

export type FileAttachment = ProtocolFileAttachment;
export type MessageEntity = ProtocolMessageEntity;

type MessageOptionalProtocolField =
  | 'clientMessageId'
  | 'senderStableId'
  | 'color'
  | 'scheduledDeletionTime'
  | 'gifUrl'
  | 'emojiUrl'
  | 'emojiName'
  | 'fileUrl'
  | 'fileName'
  | 'fileSize'
  | 'files'
  | 'attachmentEncryption'
  | 'attachmentStorage'
  | 'smallCopy'
  | 'isPinned'
  | 'isEdited'
  | 'encrypted'
  | 'iv'
  | 'replyTo'
  | 'isSpoiler'
  | 'reactions'
  | 'entities';

export interface Message extends Omit<ProtocolMessageView, MessageOptionalProtocolField> {
  clientMessageId?: string;
  clientNonce?: string;
  senderStableId?: string;
  color?: string;
  scheduledDeletionTime?: number;
  gifUrl?: string;
  emojiUrl?: string;
  emojiName?: string;
  fileUrl?: string;
  fileName?: string;
  fileSize?: number;
  files?: FileAttachment[];
  attachmentEncryption?: AttachmentEncryptionMeta;
  attachmentStorage?: AttachmentStorageMeta;
  smallCopy?: SmallCopyMeta;
  isPinned?: boolean;
  isEdited?: boolean;
  encrypted?: boolean;
  iv?: string;
  replyTo?: string;
  isSpoiler?: boolean;
  reactions?: Record<string, string[]>;
  entities?: MessageEntity[];
  isBot?: boolean;
  /** It came through an address that posts: its links load nothing by themselves. */
  plainLinks?: boolean;
  isDeleted?: boolean;
  deletionExpireTime?: number;
  persistenceState?: 'failed' | 'retrying';
  persistenceError?: string;
  persistenceAttempts?: number;
  deliveryState?: 'queued' | 'sending' | 'failed';
  deliveryError?: string;
  deliveryOutcome?: 'rejected' | 'unknown';
  /** True only after the endpoint recognized a Wabi E2EE envelope. */
  e2ee?: boolean;
  /** End-to-end sender signature + AES-GCM authentication result. */
  e2eeVerified?: boolean;
  /** Room-key epoch used for this message. */
  e2eeEpoch?: number;
  e2eeSenderDeviceId?: string;
  /** Local-only failure detail. Ciphertext is never rendered as message text. */
  e2eeError?: string;
  /** Why an encrypted message is not shown: no key on this device, or it failed a check. */
  e2eeUnreadable?: 'no-key' | 'failed-check';
  localCard?: {
    kind: 'directions';
    placeId: string;
    placeLabel: string;
    poiId?: string;
    poiLabel?: string;
    layerId?: string;
    layerLabel?: string;
    building?: string;
    floor?: string;
    coordinates?: string;
    originCoordinates?: string;
    externalUrl?: string;
    externalLabel?: string;
    expiresAt?: number;
  };
}

export interface Emoji {
  id: string;
  name: string;
  displayName?: string;
  artist?: string;
  url: string;
  category: string;
  isCustom: boolean;
  type?: 'emoji' | 'sticker';
  source?: 'default' | 'openmoji' | 'custom';
  /** Bundled emoji only: the group to browse it in and its place there. See emojiGroups.ts. */
  group?: string;
  order?: number;
}

export interface User {
  id: ProtocolUserView['id'];
  username: ProtocolUserView['username'];
  handle?: ProtocolUserView['handle'];
  color: ProtocolUserView['color'];
  status: ProtocolUserView['status'];
  profilePicture?: Exclude<ProtocolUserView['profilePicture'], null>;
  bannerUrl?: string;
  overlayUrl?: string;
  overlayScale?: number;
  overlayOffsetX?: number;
  overlayOffsetY?: number;
  bio?: Exclude<ProtocolUserView['bio'], null>;
  statusMessage?: string;
  /** What the small card needs of somebody's page (lib/profilePage); null when they have none. */
  profilePage?: ProfilePageHint | null;
  joinedAt?: Exclude<ProtocolUserView['joinedAt'], null>;
  dbUserId?: Exclude<ProtocolUserView['dbUserId'], null>;
  roles?: Exclude<ProtocolUserView['roles'], null>;
  highestRole?: Exclude<ProtocolUserView['highestRole'], null>;
  roleColor?: ProtocolUserView['roleColor'];
  usernameFont?: Exclude<ProtocolUserView['usernameFont'], null>;
  isBot?: boolean;
  isRegistered?: boolean;
  badges?: UserBadge[];
  /** Known by name only (guestMemberVisibility.ts): names old posts, is on no list of people. */
  nameOnly?: boolean;
}

export interface UserBadge { id: string; icon: string; label: string; }

export type VoiceChannelSettings = ProtocolVoiceChannelSettings;

type ChannelOptionalProtocolField =
  | 'description'
  | 'watchQueueEnabled'
  | 'minRole'
  | 'type'
  | 'isBreakout'
  | 'breakoutIndex'
  | 'members'
  | 'avatar'
  | 'parentChannelId'
  | 'parentMessageId'
  | 'threadArchived'
  | 'threadLocked'
  | 'threadAutoArchiveMinutes'
  | 'threadLastActivityAt'
  | 'autoDeleteAfter'
  | 'isTemporary'
  | 'persistMessages'
  | 'pinnedBy'
  | 'voiceSettings'
  | 'topic'
  | 'position'
  | 'parentId';

export interface Channel extends Omit<ProtocolChannelView, ChannelOptionalProtocolField> {
  description?: Exclude<ProtocolChannelView['description'], null>;
  watchQueueEnabled?: Exclude<ProtocolChannelView['watchQueueEnabled'], null>;
  minRole?: Exclude<ProtocolChannelView['minRole'], null>;
  createdAt: ProtocolChannelView['createdAt'];
  type?: Exclude<ProtocolChannelView['type'], null>;
  isBreakout?: Exclude<ProtocolChannelView['isBreakout'], null>;
  breakoutIndex?: Exclude<ProtocolChannelView['breakoutIndex'], null>;
  members?: Exclude<ProtocolChannelView['members'], null>;
  ownerId?: string;
  membershipRevision?: string;
  otherUser?: User;
  memberUsers?: User[];
  avatar?: ProtocolChannelView['avatar'];
  parentChannelId?: Exclude<ProtocolChannelView['parentChannelId'], null>;
  parentMessageId?: Exclude<ProtocolChannelView['parentMessageId'], null>;
  threadArchived?: Exclude<ProtocolChannelView['threadArchived'], null>;
  threadLocked?: Exclude<ProtocolChannelView['threadLocked'], null>;
  threadAutoArchiveMinutes?: Exclude<ProtocolChannelView['threadAutoArchiveMinutes'], null>;
  threadLastActivityAt?: Exclude<ProtocolChannelView['threadLastActivityAt'], null>;
  /**
   * How long new messages are kept: a label such as '24h', 'live', or null (also the word 'forever')
   * when nothing is deleted by itself. Missing when the server has not said. Read it with
   * `roomRetention` (retentionDisplay.ts), which keeps those apart.
   */
  autoDeleteAfter?: string | null;
  isTemporary?: Exclude<ProtocolChannelView['isTemporary'], null>;
  persistMessages?: Exclude<ProtocolChannelView['persistMessages'], null>;
  pinnedBy?: Exclude<ProtocolChannelView['pinnedBy'], null>;
  voiceSettings?: VoiceChannelSettings;
  /** Voice rooms: whether this account has joined it. Older servers do not say. */
  joined?: boolean;
  topic?: Exclude<ProtocolChannelView['topic'], null>;
  forceSpoiler?: boolean;
  sortOrder?: number;
  position?: number;
  parentId?: string;
}
