import { randomUUID } from 'node:crypto';
import type { EnrichmentCoordinator } from './enrichment-coordinator.js';

/** Opt-in host lifecycle. Must replace, not accompany, the legacy refresh loop
 * for migrated capabilities. Nothing starts merely by importing this module.
 */
export class EnrichmentWorker {
  private readonly id=`enrichment-${randomUUID()}`;
  private timer:ReturnType<typeof setTimeout>|null=null;
  private active:Promise<void>|null=null;
  private controller:AbortController|null=null;
  private lastEnqueueAt:number|null=null;
  private wakeRequested=false;

  public constructor(private readonly coordinator:Pick<EnrichmentCoordinator,'enqueueDue'|'runNext'>,
    private readonly observe:(event:{outcome:string;queued?:number})=>void=()=>{},private readonly initialDelayMs=120000,
    private readonly sweepMs=3600000) {}

  public start():void {
    if (this.controller || this.active) return;
    this.controller=new AbortController();
    this.lastEnqueueAt=null;
    this.wakeRequested=false;
    this.schedule(this.initialDelayMs);
  }

  public async stop():Promise<void> {
    const controller=this.controller;
    this.controller=null;
    controller?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer=null;
    await this.active;
  }

  public wake(enqueue=false):void {
    if(enqueue)this.lastEnqueueAt=null;
    if(!this.controller)return;
    if(this.active){this.wakeRequested=true;return;}
    if(this.timer)clearTimeout(this.timer);
    this.schedule(0);
  }

  private schedule(delay:number):void {
    if (!this.controller) return;
    this.timer=setTimeout(()=>{
      this.timer=null;
      const signal=this.controller?.signal;
      if (!signal) return;
      this.active=this.run(signal).finally(()=>{this.active=null;});
    },delay);
    this.timer.unref();
  }

  private async run(signal:AbortSignal):Promise<void> {
    let delay=15000;
    try {
      if (this.lastEnqueueAt===null || Date.now()-this.lastEnqueueAt>=this.sweepMs) {
        const queued=await this.coordinator.enqueueDue();
        this.lastEnqueueAt=Date.now();this.emit({outcome:'enqueued',queued});
      }
      signal.throwIfAborted();
      const worked=await this.coordinator.runNext(this.id,signal);
      // Yield to the event loop; HTTP pacing belongs to each provider's gate.
      // Internal/no-op jobs must not pay an unrelated network delay.
      delay=worked?0:15000;
    } catch {
      if (!signal.aborted) this.emit({outcome:'iteration_failed'});
    } finally {
      if (!signal.aborted) this.schedule(this.wakeRequested?0:delay);
      this.wakeRequested=false;
    }
  }

  private emit(event:{outcome:string;queued?:number}):void { try{this.observe(event);}catch{/* telemetry is optional */} }
}
