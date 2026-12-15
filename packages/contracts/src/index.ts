import { z } from 'zod';
export { PLAYBACK_PROTOCOL_VERSION } from './playback-protocol.js';

export const userRoleSchema = z.enum(['user', 'admin']);
export type UserRole = z.infer<typeof userRoleSchema>;

export const sessionUserSchema = z.object({
  id: z.uuid(),
  email: z.email(),
  displayName: z.string().min(1).max(100),
  role: userRoleSchema,
});
export type SessionUser = z.infer<typeof sessionUserSchema>;

export const loginRequestSchema = z.object({
  email: z.email().max(320),
  password: z.string().min(1).max(1024),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;
// Expected identity constrains renewal; it never replaces credential verification.
export const renewSessionRequestSchema = loginRequestSchema.extend({ expectedUserId: z.uuid() }).strict();
export type RenewSessionRequest = z.infer<typeof renewSessionRequestSchema>;

export const passwordSchema = z
  .string()
  .min(12, 'La contraseña debe tener al menos 12 caracteres.')
  .max(1024);

export const createInvitationRequestSchema = z.object({
  email: z.email().max(320),
  role: userRoleSchema.default('user'),
});
export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;

export const acceptInvitationRequestSchema = z.object({
  token: z.string().min(32).max(256),
  displayName: z.string().trim().min(1).max(100),
  password: passwordSchema,
});
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

export const recoveryRequestSchema = z.object({
  email: z.email().max(320),
});
export type RecoveryRequest = z.infer<typeof recoveryRequestSchema>;

export const completeRecoveryRequestSchema = z.object({
  token: z.string().min(32).max(256),
  password: passwordSchema,
});
export type CompleteRecoveryRequest = z.infer<typeof completeRecoveryRequestSchema>;

export const sessionResponseSchema = z.object({
  user: sessionUserSchema,
  expiresAt: z.iso.datetime(),
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const accountSessionSchema = z.object({
  id: z.uuid(), current: z.boolean(), userAgent: z.string().nullable(),
  createdAt: z.iso.datetime(), lastSeenAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});
export type AccountSession = z.infer<typeof accountSessionSchema>;
export const accountSessionsResponseSchema = z.object({
  sessions: z.array(accountSessionSchema), hasMore: z.boolean(),
});
export type AccountSessionsResponse = z.infer<typeof accountSessionsResponseSchema>;
export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(1024), newPassword: passwordSchema,
}).strict();
export const manageUserRequestSchema = z.object({
  role: userRoleSchema, disabled: z.boolean(), expectedUpdatedAt: z.iso.datetime(),
  currentPassword: z.string().min(1).max(1024),
}).strict();
export type ManageUserRequest = z.infer<typeof manageUserRequestSchema>;
export interface ManagedUser extends SessionUser { disabled: boolean; updatedAt: string; createdAt: string; }
export interface ManagedInvitation { id: string; email: string; role: UserRole; createdAt: string; expiresAt: string; expired: boolean; }
export interface AccountAuditEntry { id: string; eventType: string; occurredAt: string; subjectEmail: string | null; actorEmail: string | null; }
export const accountSessionsQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(10000).default(0),
}).strict();
export const revokeAccountSessionsSchema = z.object({ scope: z.enum(['others', 'all']) }).strict();

export const apiErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  requestId: z.string().optional(),
  details: z.unknown().optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export const sourceCapabilitySchema = z.enum([
  'browse',
  'search',
  'coverArt',
  'lyrics',
  'structuredLyrics',
  'stream',
  'transcode',
  'playlists',
  'scrobble',
  'topSongsByArtistId',
]);
export type SourceCapability = z.infer<typeof sourceCapabilitySchema>;

export const musicSourceSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  enabled: z.boolean(),
  healthy: z.boolean(),
  capabilities: z.array(sourceCapabilitySchema),
  lastCheckedAt: z.iso.datetime().nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
});
export type MusicSourceSummary = z.infer<typeof musicSourceSummarySchema>;

export const configureMusicSourceRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  baseUrl: z.url().refine((value) => ['http:', 'https:'].includes(new URL(value).protocol)),
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(1024),
});
export type ConfigureMusicSourceRequest = z.infer<typeof configureMusicSourceRequestSchema>;

export const adminMusicSourceSchema = musicSourceSummarySchema.extend({
  baseUrl: z.url(),
  adapterType: z.literal('navidrome'),
  serverVersion: z.string().nullable(),
});
export type AdminMusicSource = z.infer<typeof adminMusicSourceSchema>;

export const catalogSyncCountsSchema = z.object({
  artists: z.number().int().nonnegative(),
  albums: z.number().int().nonnegative(),
  tracks: z.number().int().nonnegative(),
});
export type CatalogSyncCounts = z.infer<typeof catalogSyncCountsSchema>;

export const catalogSyncStatusSchema = z.object({
  status: z.enum(['idle', 'running', 'succeeded', 'failed']),
  startedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  counts: catalogSyncCountsSchema.nullable(),
});
export type CatalogSyncStatus = z.infer<typeof catalogSyncStatusSchema>;

export const catalogSyncTriggerResponseSchema = catalogSyncStatusSchema.extend({
  started: z.boolean(),
});
export type CatalogSyncTriggerResponse = z.infer<typeof catalogSyncTriggerResponseSchema>;

export const topSongsRefreshStatusSchema = z.object({
  pending: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  artists: z.number().int().nonnegative(),
  useful: z.number().int().nonnegative(),
  empty: z.number().int().nonnegative(),
  stale: z.number().int().nonnegative(),
});
export type TopSongsRefreshStatus = z.infer<typeof topSongsRefreshStatusSchema>;

export const topSongsRefreshTriggerResponseSchema = topSongsRefreshStatusSchema.extend({
  queued: z.number().int().nonnegative(),
});
export type TopSongsRefreshTriggerResponse = z.infer<typeof topSongsRefreshTriggerResponseSchema>;

export const trackSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** Reviewed presentation hint for a selected version; does not change identity. */
  versionLabel: z.string().min(1).max(200).optional(),
  artist: z.string(),
  artistId: z.string().nullable(),
  album: z.string(),
  albumId: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  coverUrl: z.string().nullable(),
  year: z.number().int().nullable(),
  genres: z.array(z.string()).default([]),
  favorite: z.boolean(),
});
export type Track = z.infer<typeof trackSchema>;
export * from './playlists.js';
export interface PlaylistItem { id: string; ordinal: number; track: Track; originQueueItemId?: string | null; availability: 'available' | 'missing' | 'source_unavailable' | 'unknown' }
export interface PlaylistPage { playlist: import('./playlists.js').PlaylistSummary; items: PlaylistItem[]; nextOffset: number | null }

export const artistSchema = z.object({
  id: z.string(),
  name: z.string(),
  coverUrl: z.string().nullable(),
  albumCount: z.number().int().nonnegative(),
  favorite: z.boolean(),
});
export type Artist = z.infer<typeof artistSchema>;

export const albumSchema = z.object({
  id: z.string(),
  name: z.string(),
  artist: z.string(),
  artistId: z.string().nullable(),
  coverUrl: z.string().nullable(),
  songCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  year: z.number().int().nullable(),
  genre: z.string().nullable(),
  genres: z.array(z.string()).default([]),
  favorite: z.boolean(),
  playCount: z.number().int().nonnegative().nullable(),
  lastPlayedAt: z.iso.datetime().nullable(),
});
export type Album = z.infer<typeof albumSchema>;

export const genreSchema = z.object({
  name: z.string(),
  albumCount: z.number().int().nonnegative(),
  songCount: z.number().int().nonnegative(),
});
export type Genre = z.infer<typeof genreSchema>;

export const albumDetailSchema = albumSchema.extend({ tracks: z.array(trackSchema) });
export type AlbumDetail = z.infer<typeof albumDetailSchema>;

export const artistGenreTagSchema = z.object({
  name: z.string(),
  browsable: z.boolean(),
  reference: z.string().nullable(),
});
export type ArtistGenreTag = z.infer<typeof artistGenreTagSchema>;

export const metadataAttributionSchema = z.object({
  field: z.enum(['biography', 'image', 'genres', 'related', 'popular']),
  historical: z.boolean(),
  sources: z.array(z.object({name:z.string(),url:z.string().nullable(),license:z.string().nullable()})),
});
export type MetadataAttribution = z.infer<typeof metadataAttributionSchema>;

export const biographyTranslationSchema=z.object({
  provider:z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),providerName:z.string().min(1).max(200),
  providerUrl:z.url().refine(value=>{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password;}),
  sourceLanguage:z.string().regex(/^[a-z]{2,3}$/),targetLanguage:z.literal('en'),
  translatedAt:z.iso.datetime({offset:true}),sourceHash:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type BiographyTranslation=z.infer<typeof biographyTranslationSchema>;

export const artistDetailSchema = artistSchema.extend({
  albums: z.array(albumSchema),
  // Unknown until the source has a complete local catalog. Never sum album sizes.
  songCount: z.number().int().nonnegative().nullable().optional(),
  genres: z.array(artistGenreTagSchema).default([]),
  biography: z.string().nullable(),
  biographyTranslation:biographyTranslationSchema.nullable().optional(),
  externalUrl: z.url().nullable(),
  similarArtists: z.array(artistSchema),
  topTracks: z.array(trackSchema),
  metadataAttribution: z.array(metadataAttributionSchema).optional(),
});
export type ArtistDetail = z.infer<typeof artistDetailSchema>;

export const artistGenreTagsResponseSchema = z.object({
  genres: z.array(artistGenreTagSchema),
  metadataAttribution: z.array(metadataAttributionSchema).optional(),
});
export type ArtistGenreTagsResponse = z.infer<typeof artistGenreTagsResponseSchema>;

export const searchResponseSchema = z.object({
  artists: z.array(artistSchema).default([]),
  albums: z.array(albumSchema).default([]),
  tracks: z.array(trackSchema),
  nextCursor: z.string().nullable(),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const habitPeriodSchema = z.enum(['7d', '30d', '12m', 'all']);
export type HabitPeriod = z.infer<typeof habitPeriodSchema>;
export const habitKindSchema = z.enum(['artists', 'albums', 'tracks']);
export type HabitKind = z.infer<typeof habitKindSchema>;

const habitMetricsSchema = z.object({
  listenedMs: z.number().int().nonnegative(),
  playStarts: z.number().int().nonnegative(),
  qualifiedPlays: z.number().int().nonnegative(),
  importedPlays: z.number().int().nonnegative(),
  completions: z.number().int().nonnegative(),
  skips: z.number().int().nonnegative(),
  trackCount: z.number().int().nonnegative(),
  lastPlayedAt: z.iso.datetime().nullable(),
  estimated: z.boolean(),
});

export const habitArtistSchema = artistSchema.extend(habitMetricsSchema.shape);
export type HabitArtist = z.infer<typeof habitArtistSchema>;
export const habitAlbumSchema = albumSchema.extend(habitMetricsSchema.shape);
export type HabitAlbum = z.infer<typeof habitAlbumSchema>;
export const habitTrackSchema = trackSchema.extend(habitMetricsSchema.shape);
export type HabitTrack = z.infer<typeof habitTrackSchema>;

export const habitsResponseSchema = z.object({
  kind: habitKindSchema,
  period: habitPeriodSchema,
  dataSince: z.iso.datetime().nullable(),
  artists: z.array(habitArtistSchema),
  albums: z.array(habitAlbumSchema),
  tracks: z.array(habitTrackSchema),
  nextCursor: z.string().nullable(),
});
export type HabitsResponse = z.infer<typeof habitsResponseSchema>;

export const libraryHomeResponseSchema = z.object({
  recentlyPlayed: z.array(trackSchema),
  topArtists: z.array(habitArtistSchema),
  habitsSince: z.iso.datetime().nullable(),
  recentlyAdded: z.array(albumSchema),
  rediscover: z.array(albumSchema),
});
export type LibraryHomeResponse = z.infer<typeof libraryHomeResponseSchema>;

export const libraryStatsResponseSchema = z.object({
  artists: z.number().int().nonnegative(),
  albums: z.number().int().nonnegative(),
  tracks: z.number().int().nonnegative(),
  genres: z.number().int().nonnegative(),
  ready: z.boolean(),
  syncedAt: z.iso.datetime().nullable(),
});
export type LibraryStatsResponse = z.infer<typeof libraryStatsResponseSchema>;

export const albumListResponseSchema = z.object({
  albums: z.array(albumSchema),
  nextCursor: z.string().nullable(),
});
export type AlbumListResponse = z.infer<typeof albumListResponseSchema>;

export const artistListResponseSchema = z.object({
  artists: z.array(artistSchema),
  total: z.number().int().nonnegative().optional(),
  nextCursor: z.string().nullable(),
});
export type ArtistListResponse = z.infer<typeof artistListResponseSchema>;

export const trackListResponseSchema = z.object({
  tracks: z.array(trackSchema),
  nextCursor: z.string().nullable(),
});
export type TrackListResponse = z.infer<typeof trackListResponseSchema>;
/** Complete, ordered favorite membership captured by one database read. */
export interface FavoriteDownloadSelection { references: string[] }

export const resolveTracksRequestSchema = z.object({
  references: z.array(z.string().min(1).max(2048)).min(1).max(500),
});
export type ResolveTracksRequest = z.infer<typeof resolveTracksRequestSchema>;
export const musicLookupFailureSchema = z.object({
  reference: z.string(),
  code: z.enum(['not_found', 'service_unavailable', 'timeout', 'unknown']),
  retryAfterMs: z.number().int().nonnegative().optional(),
});
export type MusicLookupFailure = z.infer<typeof musicLookupFailureSchema>;
export const resolveTracksResponseSchema = z.object({
  tracks: z.array(trackSchema), failures: z.array(musicLookupFailureSchema).optional(),
});
export type ResolveTracksResponse = z.infer<typeof resolveTracksResponseSchema>;

export const favoriteTrackRequestSchema = z.object({ favorite: z.boolean() });
export type FavoriteTrackRequest = z.infer<typeof favoriteTrackRequestSchema>;
export const favoriteTrackResponseSchema = z.object({
  reference: z.string(),
  favorite: z.boolean(),
});
export type FavoriteTrackResponse = z.infer<typeof favoriteTrackResponseSchema>;

export const genreListResponseSchema = z.object({ genres: z.array(genreSchema) });
export type GenreListResponse = z.infer<typeof genreListResponseSchema>;

export const genreDetailResponseSchema = z.object({
  genre: z.string(),
  albums: z.array(albumSchema),
  tracks: z.array(trackSchema),
});
export type GenreDetailResponse = z.infer<typeof genreDetailResponseSchema>;

export const lyricWordSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative().nullable(),
  text: z.string(),
});
export const lyricLineSchema = z.object({
  startMs: z.number().int().nonnegative().nullable(),
  endMs: z.number().int().nonnegative().nullable().optional(),
  text: z.string(),
  words: z.array(lyricWordSchema).optional(),
});
export const lyricsDocumentSchema = z.object({
  displayArtist: z.string().nullable(),
  displayTitle: z.string().nullable(),
  language: z.string().nullable(),
  synced: z.boolean(),
  lines: z.array(lyricLineSchema),
});
export const lyricsResponseSchema = z.object({
  lyrics: z.array(lyricsDocumentSchema),
  adjustmentMs: z.number().int().min(-30_000).max(30_000),
  availability: z.enum(['available', 'not_found', 'temporarily_unavailable']),
});
export type LyricsResponse = z.infer<typeof lyricsResponseSchema>;
export const lyricsAdjustmentRequestSchema = z.object({
  adjustmentMs: z.number().int().min(-30_000).max(30_000),
});
export type LyricsAdjustmentRequest = z.infer<typeof lyricsAdjustmentRequestSchema>;

export const playbackStatusSchema = z.enum(['paused', 'playing', 'stopped']);
export const playbackAnchorSchema = z.object({
  attempt: z.number().int().nonnegative().default(0),
  currentQueueItemId: z.uuid().nullable(),
  playbackInstanceId: z.uuid().nullable(),
  leaseEpoch: z.number().int().nonnegative(),
});
export type PlaybackAnchor = z.infer<typeof playbackAnchorSchema>;
export * from './queue.js';
export const playbackQueueItemSchema = z.object({
  id: z.uuid(),
  trackRef: z.string(),
  ordinal: z.number().int(),
  origin: z.string(),
  priority: z.boolean().optional(),
  playlistItemId: z.uuid().nullable().optional(),
  contextType: z.string().nullable().optional(),
  contextRef: z.string().nullable().optional(),
});
export type PlaybackQueueItem = z.infer<typeof playbackQueueItemSchema>;
export const playbackFailureCodeSchema = z.enum([
  'network', 'timeout', 'decode', 'unsupported', 'not_found', 'unknown',
  'autoplay', 'authentication', 'service_unavailable', 'offline',
]);
export type PlaybackFailureCode = z.infer<typeof playbackFailureCodeSchema>;
export const playbackRenderPhaseSchema = z.enum(['unknown', 'loading', 'buffering', 'playing', 'paused', 'awaiting_interaction', 'error', 'blocked']);
export type PlaybackRenderPhase = z.infer<typeof playbackRenderPhaseSchema>;
export const playbackFailureSchema = z.object({
  code: playbackFailureCodeSchema,
  phase: z.enum(['metadata', 'start', 'stream']),
  positionMs: z.number().int().min(0).max(86_400_000),
  elapsedMs: z.number().int().min(0).max(120_000),
  retryAfterMs: z.number().int().min(0).max(86_400_000).optional(),
});
export type PlaybackFailure = z.infer<typeof playbackFailureSchema>;
export const playbackFailureNoticeSchema = playbackFailureSchema.extend({
  id: z.uuid(), trackRef: z.string(), occurredAt: z.iso.datetime(),
  outcome: z.enum(['advanced', 'blocked', 'limit', 'end', 'paused']),
});
export type PlaybackFailureNotice = z.infer<typeof playbackFailureNoticeSchema>;
export const repeatModeSchema = z.enum(['off', 'all', 'one']);
export type RepeatMode = z.infer<typeof repeatModeSchema>;
export const repeatCommandSchema = z.object({
  commandId: z.uuid(), expectedRevision: z.number().int().nonnegative(),
  expectedQueueRevision: z.number().int().nonnegative(),
  expectedRepeatMode: repeatModeSchema, mode: repeatModeSchema,
});
export type RepeatCommand = z.infer<typeof repeatCommandSchema>;
export const playbackSnapshotSchema = z.object({
  repeatMode: repeatModeSchema,
  attempt: z.number().int().nonnegative().default(0),
  renderPhase: playbackRenderPhaseSchema.default('unknown'),
  failures: z.array(playbackFailureNoticeSchema).default([]),
  // Absent only on older servers. Null explicitly means history without an active notice.
  activeFailureId: z.uuid().nullable().optional(),
  recoveryDeadline: z.iso.datetime().nullable().default(null),
  sessionId: z.uuid(),
  revision: z.number().int().nonnegative(),
  protocolVersion: z.literal(6),
  queueRevision: z.number().int().nonnegative(),
  queueManuallyEdited: z.boolean().optional(),
  // Retain the past/future boundary when removing the last current occurrence.
  queuePastCount: z.number().int().nonnegative().optional(),
  queueUndo: z.object({ id: z.uuid(), expiresAt: z.iso.datetime() }).nullable().optional(),
  playbackInstanceId: z.uuid().nullable(),
  status: playbackStatusSchema,
  currentQueueItemId: z.uuid().nullable(),
  currentTrackRef: z.string().nullable(),
  positionMs: z.number().int().nonnegative(),
  positionObservedAt: z.iso.datetime(),
  activeDeviceId: z.uuid().nullable(),
  leaseEpoch: z.number().int().nonnegative(),
  leaseExpiresAt: z.iso.datetime().nullable(),
  queue: z.array(playbackQueueItemSchema),
});
export type PlaybackSnapshot = z.infer<typeof playbackSnapshotSchema>;

export const playbackCommandStatusSchema = z.enum(['accepted', 'duplicate', 'conflict']);
export type PlaybackCommandResult = {
  status: z.infer<typeof playbackCommandStatusSchema>;
  snapshot: PlaybackSnapshot;
  error?: ApiError;
  notice?: string;
};
export type PlaybackWireSnapshot = Omit<PlaybackSnapshot,'queue'> & { queue?: PlaybackQueueItem[] };
export type PlaybackWireResult = Omit<PlaybackCommandResult,'snapshot'> & { snapshot:PlaybackWireSnapshot };
export type PlaybackCommandAck = (result: PlaybackWireResult) => void;

export const playbackCommandNameSchema = z.enum([
  'claim', 'select', 'select-context', 'select-playlist', 'select-favorites', 'update', 'control', 'queue-remove', 'queue-edit', 'failure', 'repeat',
]);
export type PlaybackCommandName = z.infer<typeof playbackCommandNameSchema>;
export const playbackClientDiagnosticSchema = z.object({
  kind: z.enum(['disconnect', 'connect_error', 'ack_timeout', 'audio_permission']),
  occurredAt: z.iso.datetime(),
  reason: z.string().max(200).optional(),
  command: playbackCommandNameSchema.optional(),
  commandId: z.uuid().optional(),
  elapsedMs: z.number().int().nonnegative().max(120_000).optional(),
});
export type PlaybackClientDiagnostic = z.infer<typeof playbackClientDiagnosticSchema>;

export interface ServerToClientEvents {
  'playback:state': (snapshot: Omit<PlaybackSnapshot,'queue'>) => void;
  'playback:snapshot': (snapshot: PlaybackSnapshot) => void;
  'playback:error': (error: ApiError) => void;
}

export interface ClientToServerEvents {
  'playback:repeat': (command: RepeatCommand, ack?: PlaybackCommandAck) => void;
  'playback:select-favorites': (command:{commandId:string;expectedRevision:number;shuffle:boolean;trackRef:string|null;replaceQueueRevision?:number},ack?:PlaybackCommandAck)=>void;
  'playback:queue-edit': (command: import('./queue.js').QueueEditCommand, ack?: PlaybackCommandAck) => void;
  'playback:select-playlist': (command: {
    commandId: string; expectedRevision: number; playlistId: string; playlistRevision: number;
    itemId: string | null; shuffle: boolean;
    replaceQueueRevision?: number;
  }, ack?: PlaybackCommandAck) => void;
  'playback:failure': (command: {
    commandId: string; expectedRevision: number; anchor: PlaybackAnchor; failure: PlaybackFailure;
  }, ack?: PlaybackCommandAck) => void;
  'playback:diagnostic': (diagnostic: PlaybackClientDiagnostic) => void;
  'playback:sync': (command: { lastRevision: number | null }) => void;
  'playback:claim': (
    command: { commandId: string; expectedRevision: number },
    ack?: PlaybackCommandAck,
  ) => void;
  'playback:select': (command: {
    commandId: string;
    expectedRevision: number;
    trackRef: string;
  }, ack?: PlaybackCommandAck) => void;
  'playback:select-context': (command: {
    commandId: string;
    expectedRevision: number;
    trackRefs: string[];
    selectedIndex: number;
    contextType: 'album' | 'artist' | 'search' | 'home' | 'genre' | 'favorites';
    contextRef: string | null;
    replaceQueueRevision?: number;
  }, ack?: PlaybackCommandAck) => void;
  'playback:update': (command: {
    commandId: string;
    expectedRevision: number;
    leaseEpoch: number;
    status: z.infer<typeof playbackStatusSchema>;
    renderPhase?: PlaybackRenderPhase;
    positionMs: number;
    anchor: PlaybackAnchor;
  }, ack?: PlaybackCommandAck) => void;
  'playback:control': (command: {
    commandId: string;
    expectedRevision: number;
    action: 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'retry' | 'detach';
    positionMs?: number;
    reason?: 'user' | 'ended';
    anchor: PlaybackAnchor;
  }, ack?: PlaybackCommandAck) => void;
  'playback:queue-remove': (command: {
    commandId: string;
    expectedRevision: number;
    queueItemId: string;
  }, ack?: PlaybackCommandAck) => void;
}
export interface BackupStatusResponse {
  checkedAt: string;
  overdue: boolean;
  thresholdHours: 36;
  lastAttempt: {
    startedAt: string;
    finishedAt: string | null;
    outcome: 'running' | 'succeeded' | 'failed' | 'warning' | 'interrupted';
    phase: 'destination' | 'snapshot' | 'files' | 'verification' | 'retention' | 'complete';
  } | null;
  lastSuccess: { verifiedAt: string; snapshotAt: string; bytes: number; durationMs: number } | null;
}
export * from './offline-listens.js';

/** External listening is opt-in; credentials never occur in a status response. */
export const listenBrainzConnectSchema = z.object({token:z.string().trim().min(16).max(256).regex(/^[a-zA-Z0-9-]+$/),consent:z.literal(true)}).strict();
export const listenBrainzRenewSchema = z.object({token:z.string().trim().min(16).max(256).regex(/^[a-zA-Z0-9-]+$/),requestId:z.uuid()}).strict();
export const listenBrainzRetrySchema = z.object({requestId:z.uuid()}).strict();
export interface ListenBrainzStatus {
  connected:boolean;username:string|null;enabledAt:string|null;suspended:boolean;
  pending:number;sent:number;held:number;lastError:string|null;
  oldestPendingAt?:string|null;uncertain?:number;
}
