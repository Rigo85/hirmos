import {afterEach,describe,expect,it,vi} from 'vitest';
import {EnrichmentWorker} from '../src/metadata/enrichment/enrichment-worker.js';

afterEach(()=>vi.useRealTimers());
describe('enrichment worker lifecycle',()=>{
  it('wakes immediately for manual work without overlapping an active request or restarting a stopped worker',async()=>{
    vi.useFakeTimers();let release:((v:boolean)=>void)|undefined;
    const runNext=vi.fn().mockImplementationOnce(()=>new Promise<boolean>(r=>{release=r;})).mockResolvedValue(false);
    const worker=new EnrichmentWorker({enqueueDue:async()=>0,runNext});
    worker.start();worker.wake();await vi.advanceTimersByTimeAsync(0);expect(runNext).toHaveBeenCalledTimes(1);
    worker.wake();worker.wake();await vi.advanceTimersByTimeAsync(1000);expect(runNext).toHaveBeenCalledTimes(1);
    release!(true);await vi.advanceTimersByTimeAsync(0);expect(runNext).toHaveBeenCalledTimes(2);
    await worker.stop();worker.wake();await vi.advanceTimersByTimeAsync(3600000);expect(runNext).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('drains internal work without a network delay while another service is waiting',async()=>{
    vi.useFakeTimers();let release:((value:boolean)=>void)|undefined;
    const blocked=vi.fn(async()=>new Promise<boolean>(resolve=>{release=resolve;}));
    const remote=new EnrichmentWorker({enqueueDue:async()=>0,runNext:blocked},()=>{},0);
    let count=0;
    const local=new EnrichmentWorker({enqueueDue:async()=>0,runNext:async()=>++count<=100},()=>{},0);
    remote.start();local.start();await vi.advanceTimersByTimeAsync(200);
    expect(blocked).toHaveBeenCalledTimes(1);expect(count).toBe(101);
    release!(false);await Promise.resolve();await Promise.all([remote.stop(),local.stop()]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('starts once, polls serially and enqueues due work only once per hour',async()=>{
    vi.useFakeTimers();
    const enqueueDue=vi.fn(async()=>3),runNext=vi.fn(async()=>false);
    const worker=new EnrichmentWorker({enqueueDue,runNext},()=>{},0);
    worker.start();worker.start();await vi.advanceTimersByTimeAsync(0);
    expect(enqueueDue).toHaveBeenCalledTimes(1);expect(runNext).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3599999);expect(enqueueDue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);expect(enqueueDue).toHaveBeenCalledTimes(2);
    await worker.stop();expect(vi.getTimerCount()).toBe(0);
  });
  it('aborts and drains in-flight work before stopping; no late poll restarts it',async()=>{
    vi.useFakeTimers();let received:AbortSignal|undefined;
    const runNext=vi.fn(async(_id:string,signal?:AbortSignal)=>new Promise<boolean>(resolve=>{
      received=signal;signal?.addEventListener('abort',()=>resolve(true),{once:true});
    }));
    const worker=new EnrichmentWorker({enqueueDue:async()=>0,runNext},()=>{},0);
    worker.start();await vi.advanceTimersByTimeAsync(0);expect(received?.aborted).toBe(false);
    await worker.stop();expect(received?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3600000);expect(runNext).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  });
  it('does not overlap slow work and retries a failed sweep without unhandled errors',async()=>{
    vi.useFakeTimers();const events:unknown[]=[];
    const enqueueDue=vi.fn().mockRejectedValueOnce(Error('private detail')).mockResolvedValue(1);
    let release:((value:boolean)=>void)|undefined;
    const runNext=vi.fn(async()=>new Promise<boolean>(resolve=>{release=resolve;}));
    const worker=new EnrichmentWorker({enqueueDue,runNext},e=>events.push(e),0);
    worker.start();await vi.advanceTimersByTimeAsync(15000);
    expect(enqueueDue).toHaveBeenCalledTimes(2);expect(runNext).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3600000);expect(runNext).toHaveBeenCalledTimes(1);
    release?.(true);await Promise.resolve();await worker.stop();
    expect(JSON.stringify(events)).not.toContain('private detail');expect(vi.getTimerCount()).toBe(0);
  });
  it('can restart after a full stop with a fresh cancellation signal',async()=>{
    vi.useFakeTimers();const signals:AbortSignal[]=[];
    const worker=new EnrichmentWorker({enqueueDue:async()=>0,runNext:async(_id,signal)=>{signals.push(signal!);return false;}},()=>{throw Error('logger');},0);
    worker.start();await vi.advanceTimersByTimeAsync(0);await worker.stop();
    worker.start();await vi.advanceTimersByTimeAsync(0);await worker.stop();
    expect(signals).toHaveLength(2);expect(signals[0]).not.toBe(signals[1]);expect(signals.every(s=>s.aborted)).toBe(true);
  });
});
