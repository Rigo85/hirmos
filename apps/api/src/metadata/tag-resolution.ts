import type { TagCategory, GenreEvidence } from './tag-provider.js';

export function resolveGenres(evidence: readonly GenreEvidence[]) {
  const groups = new Map<string, { name: string; score: number; evidence: GenreEvidence[] }>();
  for (const item of evidence) {
    if (item.category !== 'genre') continue;
    const key = item.normalizedName.toLocaleLowerCase();
    const group = groups.get(key) ?? { name: item.normalizedName, score: 0, evidence: [] };
    group.score += item.score;
    group.evidence.push(item);
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, 5)
    .map((tag) => ({ ...tag, slug: tagSlug(tag.name) }));
}

export function normalizeTag(raw: string, aliases = new Map<string, string>()): string {
  const compact = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const key = compact.toLocaleLowerCase();
  const alias = aliases.get(key);
  if (alias) return alias;
  return compact.split(' ').map((word) => word
    ? word[0]!.toLocaleUpperCase() + word.slice(1).toLocaleLowerCase()
    : word).join(' ');
}

export function classifyTag(raw: string, artistName = ''): TagCategory {
  const value = raw.normalize('NFKC').trim().toLocaleLowerCase();
  if (!value || value === artistName.trim().toLocaleLowerCase()) return 'unknown';
  if (/^(?:19|20)\d0s$|^\d{2}s$/.test(value)) return 'era';
  if (/^(american|british|canadian|german|french|spanish|swedish|norwegian|australian|japanese|latin)$/.test(value)) return 'origin';
  if (/^(seen live|favorites?|favourites?|supergroup|male vocalists?|female vocalists?|instrumental)$/.test(value)) return 'descriptor';
  if (/(rock|metal|pop|jazz|blues|punk|folk|country|electronic|ambient|classical|soul|funk|reggae|rap|hip hop|grunge|gothic|industrial|alternative|indie|emo|ska|world|latin|soundtrack|new wave|techno|house|trance|disco|hardcore|metalcore|post-grunge)/.test(value)) return 'genre';
  return 'unknown';
}

function tagSlug(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
