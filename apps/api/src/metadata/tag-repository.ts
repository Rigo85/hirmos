import type { Database } from '../db/database.js';
import type { TagEvidence } from './tag-provider.js';
import { resolveGenres } from './tag-resolution.js';
import { createHash } from 'node:crypto';

type QueryDatabase = Pick<Database, 'query'>;
type ResolvedTag = ReturnType<typeof resolveGenres>[number];
interface EvidenceRow {
  provider: TagEvidence['provider']; raw_name: string; normalized_name: string;
  category: TagEvidence['category']; score: number;
}
export interface ArtistEvidenceSnapshot {
  revision: string | null; refreshDue: boolean; evidence: TagEvidence[];
}

export class TagRepository {
  public constructor(private readonly db: Database) {}

  public async aliases(): Promise<Map<string, string>> {
    const result = await this.db.query<{ alias_key: string; canonical_name: string }>(
      'SELECT alias_key, canonical_name FROM metadata_tag_aliases',
    );
    return new Map(result.rows.map(row => [row.alias_key, row.canonical_name]));
  }

  public artistEvidence(sourceId: string, remoteArtistId: string,
    provider: TagEvidence['provider']): Promise<ArtistEvidenceSnapshot> {
    return readSnapshot(this.db, sourceId, remoteArtistId, provider);
  }

  public async putArtistEvidence(
    sourceId: string, remoteArtistId: string, provider: TagEvidence['provider'],
    evidence: TagEvidence[], ttlHours: number, expectedRevision: string | null,
  ): Promise<'updated' | 'unchanged' | 'retained_empty' | 'superseded'> {
    if (!Number.isSafeInteger(ttlHours) || ttlHours <= 0 || ttlHours > 24 * 365 ||
        evidence.some(item => item.provider !== provider || !item.rawName.trim() ||
          !item.normalizedName.trim() || !Number.isFinite(item.score) || item.score < 0)) {
      throw new Error('Invalid artist tag evidence');
    }
    const canonicalEvidence = serializeEvidence(evidence);
    const contentHash = createHash('sha256').update(JSON.stringify(canonicalEvidence)).digest('hex');
    return this.withArtistLock(sourceId, remoteArtistId, async db => {
      const current = await readSnapshot(db, sourceId, remoteArtistId, provider);
      if (current.revision !== expectedRevision) return 'superseded';
      if (!evidence.length && current.evidence.length) {
        // Schedule a check without falsely validating the retained positive value.
        // Retirement/corrections must be explicit, never inferred from [].
        await db.query(
          `UPDATE metadata_provider_cache SET
             next_refresh_at = now() + interval '12 hours', revision = revision + 1
           WHERE source_id = $1 AND entity_type = 'artist' AND remote_entity_id = $2
             AND provider = $3`, [sourceId, remoteArtistId, provider],
        );
        return 'retained_empty';
      }
      const unchanged = current.revision !== null &&
        JSON.stringify(serializeEvidence(current.evidence)) === JSON.stringify(canonicalEvidence);
      if (!unchanged) {
        await db.query(
          `DELETE FROM metadata_tag_evidence WHERE source_id = $1 AND entity_type = 'artist'
             AND remote_entity_id = $2 AND provider = $3`, [sourceId, remoteArtistId, provider],
        );
        await db.query(
          `INSERT INTO metadata_tag_evidence
             (source_id, entity_type, remote_entity_id, provider, raw_name, normalized_name, category, score)
           SELECT $1, 'artist', $2, $3, item.raw_name, item.normalized_name, item.category, item.score
             FROM jsonb_to_recordset($4::jsonb) AS item(
               raw_name text, normalized_name text, category text, score double precision)`,
          [sourceId, remoteArtistId, provider, JSON.stringify(canonicalEvidence)],
        );
      }
      await db.query(
        `INSERT INTO metadata_provider_cache
           (source_id, entity_type, remote_entity_id, provider, fetched_at, expires_at,
            content_hash, validated_at, next_refresh_at, revision)
         VALUES ($1, 'artist', $2, $3, now(), now() + make_interval(hours => $4),
                 $5, now(), now() + make_interval(hours => $4), 1)
         ON CONFLICT (source_id, entity_type, remote_entity_id, provider) DO UPDATE SET
           fetched_at = now(), expires_at = EXCLUDED.expires_at, content_hash = EXCLUDED.content_hash,
           validated_at = now(), next_refresh_at = EXCLUDED.next_refresh_at,
           revision = metadata_provider_cache.revision + 1`,
        [sourceId, remoteArtistId, provider, ttlHours, contentHash],
      );
      return unchanged ? 'unchanged' : 'updated';
    });
  }

  public resolveArtistTags(sourceId: string, remoteArtistId: string): Promise<ResolvedTag[]> {
    return this.withArtistLock(sourceId, remoteArtistId, async db => {
      // Use current committed evidence, including providers no longer fetched.
      // Hold the same lock as writers until the resolved tags are published.
      const rows = await db.query<EvidenceRow>(
        `SELECT provider, raw_name, normalized_name, category, score FROM metadata_tag_evidence
         WHERE source_id = $1 AND entity_type = 'artist' AND remote_entity_id = $2
         ORDER BY provider, raw_name`, [sourceId, remoteArtistId],
      );
      const tags = resolveGenres(rows.rows.map(mapEvidence));
      if (!tags.length) {
        const previous = await db.query<{ tag_name: string; tag_slug: string; score: number; evidence: TagEvidence[] }>(
          `SELECT tag_name, tag_slug, score, evidence FROM resolved_entity_tags
           WHERE source_id = $1 AND entity_type = 'artist' AND remote_entity_id = $2 ORDER BY rank`,
          [sourceId, remoteArtistId],
        );
        return previous.rows.map(row => ({ name: row.tag_name, slug: row.tag_slug, score: row.score, evidence: row.evidence }));
      }
      await db.query(
        `DELETE FROM resolved_entity_tags
         WHERE source_id = $1 AND entity_type = 'artist' AND remote_entity_id = $2`, [sourceId, remoteArtistId],
      );
      await db.query(
        `INSERT INTO resolved_entity_tags
           (source_id, entity_type, remote_entity_id, tag_name, tag_slug, score, rank, evidence)
         SELECT $1, 'artist', $2, item.tag_name, item.tag_slug, item.score, item.rank, item.evidence
           FROM jsonb_to_recordset($3::jsonb) AS item(
             tag_name text, tag_slug text, score double precision, rank integer, evidence jsonb)`,
        [sourceId, remoteArtistId, JSON.stringify(tags.map((tag, index) => ({
          tag_name: tag.name, tag_slug: tag.slug, score: tag.score, rank: index + 1, evidence: tag.evidence,
        })))],
      );
      return tags;
    });
  }

  private withArtistLock<T>(sourceId: string, remoteArtistId: string, operation: (db: QueryDatabase) => Promise<T>): Promise<T> {
    if (!this.db.transaction) throw new Error('Artist tags require a transactional database');
    return this.db.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['hirmos-artist-tags', sourceId, remoteArtistId])]);
      return operation(db);
    });
  }
}

async function readSnapshot(db: QueryDatabase, sourceId: string, remoteArtistId: string,
  provider: TagEvidence['provider']): Promise<ArtistEvidenceSnapshot> {
  // A single statement keeps revision and evidence on the same committed snapshot.
  const result = await db.query<{ revision: string; refresh_due: boolean; evidence: EvidenceRow[] }>(
    `SELECT c.revision::text, COALESCE(c.next_refresh_at, c.expires_at) <= now() AS refresh_due,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', e.provider,
         'raw_name', e.raw_name, 'normalized_name', e.normalized_name, 'category', e.category, 'score', e.score)
         ORDER BY e.raw_name) FROM metadata_tag_evidence e
         WHERE e.source_id = c.source_id AND e.entity_type = c.entity_type
           AND e.remote_entity_id = c.remote_entity_id AND e.provider = c.provider), '[]'::jsonb) AS evidence
     FROM metadata_provider_cache c
     WHERE c.source_id = $1 AND c.entity_type = 'artist' AND c.remote_entity_id = $2 AND c.provider = $3`,
    [sourceId, remoteArtistId, provider],
  );
  const row = result.rows[0];
  return row ? { revision: row.revision, refreshDue: row.refresh_due, evidence: row.evidence.map(mapEvidence) }
    : { revision: null, refreshDue: true, evidence: [] };
}
function serializeEvidence(evidence: TagEvidence[]) {
  return evidence.map(item => ({ raw_name: item.rawName, normalized_name: item.normalizedName,
    category: item.category, score: item.score })).sort((left, right) => left.raw_name.localeCompare(right.raw_name));
}
function mapEvidence(row: EvidenceRow): TagEvidence {
  return { provider: row.provider, rawName: row.raw_name, normalizedName: row.normalized_name,
    category: row.category, score: row.score };
}
