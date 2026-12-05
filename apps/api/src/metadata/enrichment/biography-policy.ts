/** Product policy shared by acquisition, selection and public reads. A language
 * tag is provider evidence, never inferred from the artist name or text length.
 * Untagged historical text remains stored but is not eligible for display.
 */
export const biographyLanguages: readonly string[] = Object.freeze(['en']);

export function isBiographyLanguageAllowed(language: string | null | undefined): boolean {
  return typeof language === 'string' && /^en(?:-[a-z0-9]{2,8})*$/i.test(language);
}
