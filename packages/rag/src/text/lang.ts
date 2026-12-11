const DEVANAGARI_LETTER = /(?=\p{L})\p{Script=Devanagari}/gu;
const LETTER = /\p{L}/gu;

/** Share of Devanagari letters among all letters: >=0.6 hi, <=0.1 en, else mixed. */
export function detectLang(s: string): "en" | "hi" | "mixed" {
  const letters = s.match(LETTER)?.length ?? 0;
  if (letters === 0) return "en";
  const dev = s.match(DEVANAGARI_LETTER)?.length ?? 0;
  const share = dev / letters;
  if (share >= 0.6) return "hi";
  if (share <= 0.1) return "en";
  return "mixed";
}
