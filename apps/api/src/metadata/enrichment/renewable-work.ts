/** Renew ownership while SQL progresses, not a global elapsed-time budget.
 * A stalled reader has a separate inactivity cutoff. No overlapping renewals;
 * stop awaits the in-flight renewal before publication releases ownership. */
export class RenewableWork {
 private readonly controller=new AbortController();
 private timer:ReturnType<typeof setTimeout>|undefined;
 private pending:Promise<void>=Promise.resolve();
 private stopped=false;
 private lastProgress=Date.now();
 readonly signal:AbortSignal;
 constructor(private readonly renew:()=>Promise<void>,parent?:AbortSignal,
  private readonly intervalMs=10000,private readonly idleMs=60000){
  this.signal=AbortSignal.any([this.controller.signal,...(parent?[parent]:[])]);
  this.schedule();
 }
 progress=()=>{this.lastProgress=Date.now();};
 private schedule(){
  if(this.stopped||this.signal.aborted)return;
  this.timer=setTimeout(()=>{
   this.pending=this.tick().catch(error=>{this.controller.abort(error);}).finally(()=>this.schedule());
  },this.intervalMs);this.timer.unref();
 }
 private async tick(){
  this.signal.throwIfAborted();
  if(Date.now()-this.lastProgress>=this.idleMs)throw new Error('SQL evaluation stopped making progress');
  await this.renew();
 }
 async finish(){
  await this.stop();this.signal.throwIfAborted();await this.tick();
 }
 async stop(){this.stopped=true;clearTimeout(this.timer);await this.pending;}
}
