import {describe,it,expect} from 'vitest';
import {taggedTitle,compatibleTaggedDates} from '../src/metadata/enrichment/tagged-recording-title.js';
describe('bounded title context for explicit tags',()=>{
 it('normalizes typographic hyphens without erasing retake identity',()=>{
  expect(taggedTitle('Song (long‐lost retake, June 1975)')).toMatchObject({title:'song (long-lost retake)',contextChanged:true});
  expect(taggedTitle('Song (long-lost retake)').title).not.toBe(taggedTitle('Song').title);
 });
 it('allows extra remote dates but requires corroboration for a date removed locally',()=>{
  expect(compatibleTaggedDates(taggedTitle('Song'),taggedTitle('Song (June 1975)'),'' )).toBe(true);
  expect(compatibleTaggedDates(taggedTitle('Song (June 1975)'),taggedTitle('Song'),'' )).toBe(false);
 });
 it('rejects incompatible full days and respects an abbreviated month/year',()=>{
  expect(compatibleTaggedDates(taggedTitle('Song (1974-03-30)'),taggedTitle('Song'),'live 1974-03-31')).toBe(false);
  expect(compatibleTaggedDates(taggedTitle("Song (March ’74)"),taggedTitle('Song'),'live 1974-03-31')).toBe(true);
 });
 it.each(['Part II','fast','German version','London, June 1986','alternate take','interview with Alice'])('does not erase arbitrary qualifiers: %s',detail=>{
  expect(taggedTitle(`Song (${detail})`).title).toContain(detail.toLowerCase());
 });
});
