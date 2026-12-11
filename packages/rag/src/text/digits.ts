/** Map Devanagari digits (०-९) to ASCII 0-9. */
export function toAsciiDigits(s: string): string {
  return s.replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x0966));
}
