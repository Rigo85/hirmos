import type { MetadataValues, Provenance } from './contracts.js';
import { isBiographyLanguageAllowed } from './biography-policy.js';

export interface BiographySelection {
  value: MetadataValues['biography'];
  provenance: Provenance;
}

/** Identity, persistence and source authorization are checked by the repository.
 * A transport failure cannot discard a previously selected English biography.
 */
export function selectBiography(candidates: readonly BiographySelection[], current: BiographySelection | null,
  providerOrder: readonly string[]): BiographySelection | null {
  const usable = candidates.filter(item => item.provenance.persistence === 'allowed' && item.value.text.trim()
    && isBiographyLanguageAllowed(item.value.language));
  // A retained value does not acquire a new validation date merely by being read.
  if (current?.value.text.trim() && isBiographyLanguageAllowed(current.value.language)) usable.push(current);
  if (!usable.length) return null;
  const providerRank = (value: BiographySelection) => {
    const index = providerOrder.indexOf(value.provenance.provider);
    return index < 0 ? providerOrder.length : index;
  };
  usable.sort((a, b) => Number(!!a.value.translation)-Number(!!b.value.translation)
    || providerRank(a) - providerRank(b)
    || Number(b.provenance.provider === current?.provenance.provider) - Number(a.provenance.provider === current?.provenance.provider)
    || Date.parse(b.provenance.observedAt) - Date.parse(a.provenance.observedAt)
    || a.provenance.provider.localeCompare(b.provenance.provider));
  return usable[0]!;
}
