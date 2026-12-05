import {describe,it,expect} from 'vitest';
import {isBiographyLanguageAllowed,biographyLanguages} from '../src/metadata/enrichment/biography-policy.js';

describe('global biography language policy',()=>{
 it('requests English without a Spanish fallback',()=>expect(biographyLanguages).toEqual(['en']));
 it.each(['en','en-US','EN-gb'])('accepts the explicit English language tag %s',language=>expect(isBiographyLanguageAllowed(language)).toBe(true));
 it.each([null,undefined,'','es','es-EN','english','en_Us','en-',' en '])('does not infer English from %s',language=>expect(isBiographyLanguageAllowed(language)).toBe(false));
});
