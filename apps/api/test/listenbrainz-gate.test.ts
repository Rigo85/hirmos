import {describe,it,expect} from 'vitest';
import {listenBrainzCooldown} from '../src/metadata/enrichment/listenbrainz-database-gate.js';
describe('ListenBrainz shared request budget',()=>{
  it('keeps the 1.5 second floor regardless of generous or missing headers',()=>{
    for(const h of [{},{'x-ratelimit-remaining':'100','x-ratelimit-reset-in':'10'},{'x-ratelimit-remaining':'invalid','x-ratelimit-reset-in':'NaN'}])expect(listenBrainzCooldown(new Headers(h))).toBe(1500);
  });
  it('paces requests against a tighter remaining window and exhausted quota',()=>{
    expect(listenBrainzCooldown(new Headers({'x-ratelimit-remaining':'3','x-ratelimit-reset-in':'12'}))).toBe(4000);
    expect(listenBrainzCooldown(new Headers({'x-ratelimit-remaining':'0','x-ratelimit-reset-in':'12'}))).toBe(12000);
  });
  it('prefers relative reset time and honors a longer Retry-After',()=>{
    expect(listenBrainzCooldown(new Headers({'x-ratelimit-remaining':'0','x-ratelimit-reset-in':'4','x-ratelimit-reset':'9000','retry-after':'8'}),1000)).toBe(8000);
    expect(listenBrainzCooldown(new Headers({'x-ratelimit-remaining':'0','x-ratelimit-reset':'9'}),1000)).toBe(8000);
  });
});
