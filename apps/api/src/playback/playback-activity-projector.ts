import {databaseFailure} from '../integrations/local-work-error.js';
import type { PlaybackSnapshot } from '@hirmos/contracts';
import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../db/database.js';
import { ActivityRepository } from '../activity/activity-repository.js';

interface Transition {
  name: string;
  deviceId: string;
  action?: string;
  reason?: string;
  reportedPositionMs?: number;
  before: PlaybackSnapshot;
  after: PlaybackSnapshot;
}

export class PlaybackActivityProjector {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active: Promise<void> | null = null;
  private stopping = true;
  private failures = 0;

  public constructor(private readonly db: Database,
    private readonly logger: Pick<FastifyBaseLogger, 'info' | 'warn'>) {}

  public start(): void {
    if (!this.stopping) return;
    this.stopping = false;
    this.schedule(100);
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.active;
  }

  private schedule(delay: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.active = this.tick().finally(() => { this.active = null; });
    }, delay);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    try {
      const count = await this.runBatch();
      this.failures = 0;
      if (count) this.logger.info({ playbackProjection: { processed: count } }, 'Listening activity projected');
      this.schedule(count === 50 ? 100 : 2_000);
    } catch {
      this.failures += 1;
      const retryMs = Math.min(60_000, 1_000 * 2 ** Math.min(6, this.failures)) + Math.round(Math.random() * 1_000);
      // Do not log SQL parameters or the raw musical/user payload.
      this.logger.warn({ playbackProjection: { outcome: 'retry', failures: this.failures, retryMs } },
        'Listening projection failed; durable events retained');
      this.schedule(retryMs);
    }
  }

  public async runBatch(): Promise<number> {
    if (!this.db.transaction) throw new Error('Projection requires a transaction');
    const users=(await this.db.query<{user_id:string}>(`SELECT o.user_id FROM playback_activity_outbox o
      LEFT JOIN playback_projection_retries r ON r.user_id=o.user_id
      WHERE o.processed_at IS NULL AND (r.next_at IS NULL OR r.next_at<=clock_timestamp())
      GROUP BY o.user_id ORDER BY min(o.id) LIMIT 20`)).rows;
    let count=0;
    for(const user of users){
      if(count>=50)break;
      try{count+=await this.db.transaction(async connection=>{
        await connection.query("SET LOCAL lock_timeout='500ms'");
        await connection.query("SET LOCAL statement_timeout='2s'");
        const db:Database={...connection,close:async()=>{}};
        const lock=(await db.query<{locked:boolean}>(`SELECT pg_try_advisory_xact_lock(
          hashtext('hirmos-playback-activity'),hashtext($1)) locked`,[user.user_id])).rows[0];
        if(!lock?.locked)return 0;
        const rows=await db.query<{id:string;user_id:string;payload:Transition;occurred_at:Date}>(`
          SELECT id::text,user_id,payload,occurred_at FROM playback_activity_outbox o
          WHERE user_id=$1 AND processed_at IS NULL ORDER BY o.id LIMIT $2 FOR UPDATE`,[user.user_id,50-count]);
        const deadline=Date.now()+3000;let processed=0;
        for(const row of rows.rows){
          if(processed&&Date.now()>=deadline)break;
          await project(db,row.user_id,row.payload,row.occurred_at);
          await db.query('UPDATE playback_activity_outbox SET processed_at=clock_timestamp() WHERE id=$1',[row.id]);processed++;
        }
        await db.query('DELETE FROM playback_projection_retries WHERE user_id=$1',[user.user_id]);return processed;
      });}catch(error){
        const code=databaseFailure(error)?.sqlState??'projection_error';
        await this.db.query(`INSERT INTO playback_projection_retries(user_id,failures,next_at,last_error)
          VALUES($1,1,clock_timestamp()+interval '2 seconds',$2) ON CONFLICT(user_id) DO UPDATE SET
          failures=playback_projection_retries.failures+1,last_error=$2,updated_at=clock_timestamp(),
          next_at=clock_timestamp()+LEAST(60,power(2,LEAST(playback_projection_retries.failures+1,6)))*interval '1 second'`,[user.user_id,code]);
        this.logger.warn({playbackProjection:{outcome:'account_retry',code}},'Listening account retained for retry');
      }
    }
    return count;
  }
}

async function project(db: Database, userId: string, fact: Transition, at: Date): Promise<void> {
  const activity = new ActivityRepository(db, at);
  const { before, after } = fact;
  const instance = before.playbackInstanceId;
  const current = after.playbackInstanceId;
  const ended = fact.name === 'control' && fact.action === 'next' && fact.reason === 'ended';
  const event = (type: 'started' | 'completed' | 'skipped' | 'paused' | 'resumed' | 'seeked', snapshot: PlaybackSnapshot) =>
    activity.recordEvent({ userId, deviceId: fact.deviceId, snapshot, type });
  for (const id of new Set([instance, current].filter(Boolean))) {
    await db.query(`INSERT INTO playback_activity_instances (id, user_id)
      VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, userId]);
  }

  // Only progress on the same execution is evidence of playback. Selection is
  // an intention, and seeking must never count as listened time or a new start.
  const failed = fact.name === 'failure';
  const progress = (ended || failed) && fact.reportedPositionMs !== undefined
    ? { ...before, positionMs: fact.reportedPositionMs } : after;
  if ((fact.name === 'update' || ended || failed) && instance && instance === progress.playbackInstanceId
    && progress.positionMs > before.positionMs
    && (before.status === 'playing' || (failed && before.status === 'paused'))) {
    const started = await db.query(`UPDATE playback_activity_instances SET started = true, started_at=$3
      WHERE id = $1 AND user_id = $2 AND NOT started AND NOT closed RETURNING id`, [instance, userId, new Date(Math.max(Date.parse(before.positionObservedAt),at.getTime()-60_000))]);
    if (started.rowCount) await event('started', progress);
    const open = await db.query('SELECT id FROM playback_activity_instances WHERE id = $1 AND user_id = $2 AND NOT closed', [instance, userId]);
    // A pause may win the transaction race before the owner reports the
    // audio failure. Preserve the final positive delta already heard, without
    // changing the paused intent or counting any synthetic elapsed position.
    if (open.rowCount) await activity.recordProgress({ userId,
      before: failed && before.status === 'paused' ? { ...before, status: 'playing' } : before,
      after: progress });
    if (!failed) await db.query(`UPDATE playback_activity_instances SET technical_interruption=false
      WHERE id=$1 AND user_id=$2`, [instance,userId]);
  }
  if (failed && instance) await db.query(`UPDATE playback_activity_instances SET technical_interruption=true
    WHERE id=$1 AND user_id=$2`, [instance,userId]);

  const left = instance && (instance !== current || (after.status === 'stopped' && before.status !== 'stopped'));
  if (instance && (ended || left)) {
    const closed = await db.query<{ started: boolean; technical_interruption: boolean }>(`UPDATE playback_activity_instances SET closed = true
      WHERE id = $1 AND user_id = $2 AND NOT closed RETURNING started,technical_interruption`, [instance, userId]);
    if (closed.rows[0]?.started && !closed.rows[0].technical_interruption
      && !(fact.name==='queue-edit' && fact.action!=='select') && fact.name!=='queue-remove') {
      await event(ended ? 'completed' : 'skipped', ended ? progress : before);
    }
  } else if (instance && fact.name === 'control' && ['play', 'pause', 'seek', 'detach'].includes(fact.action ?? '')) {
    const started = await db.query('SELECT id FROM playback_activity_instances WHERE id = $1 AND user_id = $2 AND started AND NOT closed', [instance, userId]);
    if (started.rowCount) await event(fact.action === 'play' ? 'resumed' : ['pause','detach'].includes(fact.action ?? '') ? 'paused' : 'seeked', after);
  }
}
