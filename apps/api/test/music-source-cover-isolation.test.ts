import {expect,it,vi} from 'vitest';
import {MusicSourceService} from '../src/music-source/music-source-service.js';
import type {MusicSourceRepository} from '../src/music-source/music-source-repository.js';
import type {SourceCredentialCipher} from '../src/music-source/source-credential-cipher.js';
import type {MusicSourceAdapterFactory} from '../src/music-source/music-source-adapter-factory.js';
import type {CatalogRepository} from '../src/activity/catalog-repository.js';
import type {ImageCacheService} from '../src/cache/image-cache-service.js';
import type {PublishedArtistAccess} from '../src/metadata/enrichment/published-artist-reader.js';
import {encodeTrackReference} from '../src/music-source/track-reference.js';

const source='11111111-1111-4111-8111-111111111111';
function setup(independent=true,catalogAvailable=true){
  const getCoverArt=vi.fn(async()=> 'media'),create=vi.fn(()=>({getCoverArt}));
  const get=vi.fn(async()=> 'cached'),warm=vi.fn(async()=>{});
  const isLibraryCover=vi.fn(async(_source:string,id:string)=>['album','track','shared'].includes(id));
  const service=new MusicSourceService(
    {current:async()=>({id:source,enabled:true,baseUrl:'https://music.example',adapterType:'navidrome'})} as unknown as MusicSourceRepository,
    {decrypt:()=>({username:'example',password:'example'})} as SourceCredentialCipher,
    {create} as unknown as MusicSourceAdapterFactory,undefined,undefined,[],
    catalogAvailable?{isLibraryCover} as unknown as CatalogRepository:undefined,
    undefined,undefined,{get,warm} as unknown as ImageCacheService,undefined,undefined,
    independent?{} as PublishedArtistAccess:undefined);
  return {service,get,warm,create,isLibraryCover};
}
it('rejects old artist URLs before consulting the cache or source, including warming',async()=>{
  const s=setup();
  for(const id of ['artist-cover','unknown-cover']){
    await expect(s.service.cover(encodeTrackReference(source,id))).rejects.toMatchObject({failure:{code:'not_found'}});
    await expect(s.service.warmCover(source,id,320,true)).rejects.toMatchObject({failure:{code:'not_found'}});
  }
  expect(s.get).not.toHaveBeenCalled();expect(s.warm).not.toHaveBeenCalled();expect(s.create).not.toHaveBeenCalled();
});
it('preserves album, track and shared library covers in independent mode',async()=>{
  const s=setup();
  for(const id of ['album','track','shared']){
    await expect(s.service.cover(encodeTrackReference(source,id))).resolves.toBe('cached');
    await s.service.warmCover(source,id);
  }
  expect(s.get).toHaveBeenCalledTimes(3);expect(s.warm).toHaveBeenCalledTimes(3);
});
it('does not turn a catalog failure into permission to fetch an unknown image',async()=>{
  const s=setup();s.isLibraryCover.mockRejectedValueOnce(Error('database unavailable'));
  await expect(s.service.cover(encodeTrackReference(source,'artist'))).rejects.toThrow('database unavailable');
  expect(s.get).not.toHaveBeenCalled();expect(s.create).not.toHaveBeenCalled();
  const missing=setup(true,false);
  await expect(missing.service.cover(encodeTrackReference(source,'artist'))).rejects.toMatchObject({failure:{code:'not_found'}});
  expect(missing.create).not.toHaveBeenCalled();
});
it('retains the legacy cover contract when independent metadata is disabled',async()=>{
  const s=setup(false);
  await expect(s.service.cover(encodeTrackReference(source,'artist-cover'))).resolves.toBe('cached');
  expect(s.isLibraryCover).not.toHaveBeenCalled();
});
