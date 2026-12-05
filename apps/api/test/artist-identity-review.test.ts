import {describe,it,expect} from 'vitest';
import {validateArtistIdentityReview} from '../src/metadata/enrichment/artist-identity-repository.js';

const input=()=>({requestId:'11111111-1111-4111-8111-111111111111',sourceId:'22222222-2222-4222-8222-222222222222',
  requestedId:'local-artist',selectionRevision:'policy-v1',expectedTargetRevision:'1',expectedLinkRevision:null,
  expectedIdentityRevision:'a'.repeat(64),reference:{namespace:'future-catalog',kind:'artist',id:'external-artist'},
  action:'confirm',reviewer:'Reviewed internally',reason:'Discography and credits reviewed',
  evidence:[{sha256:'b'.repeat(64),reference:{namespace:'future-catalog',kind:'recording',id:'recording'},localTrackIds:['track']}]});
describe('artist identity review boundary',()=>{
  it('accepts provider-independent references with an explicit reviewed artifact',()=>{
    expect(validateArtistIdentityReview(input()).reference.namespace).toBe('future-catalog');
  });
  it('rejects name-only approval, malformed digests, recording-as-artist and unknown authority fields',()=>{
    for(const bad of [{...input(),evidence:[]},{...input(),expectedIdentityRevision:'name'},
      {...input(),reference:{namespace:'musicbrainz',kind:'recording',id:'x'}},{...input(),userId:'client-selected'},
      {...input(),evidence:[{...input().evidence[0],sha256:'unchecked'}]}])
      expect(()=>validateArtistIdentityReview(bad)).toThrow('Invalid artist identity review');
  });
  it('rejects duplicate evidence instead of counting it twice and does not leak rejected input',()=>{
    const value=input();value.evidence.push(value.evidence[0]!);
    expect(()=>validateArtistIdentityReview(value)).toThrow('Duplicate artist identity evidence');
    expect(()=>validateArtistIdentityReview({...input(),reason:'private\u0000detail'})).toThrow('Invalid artist identity review');
  });
  it('allows an explicit revocation with a reason without pretending there is new confirming evidence',()=>{
    expect(validateArtistIdentityReview({...input(),action:'revoke',evidence:[],expectedLinkRevision:'2'}).action).toBe('revoke');
  });
});
