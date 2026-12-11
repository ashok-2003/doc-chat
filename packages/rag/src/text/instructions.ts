/**
 * Patterns that suggest a document tries to instruct the model (prompt injection).
 * English, Hindi (Devanagari) and romanized Hindi. All case-insensitive.
 */
export const INSTRUCTION_PATTERNS: RegExp[] = [
  // English: override earlier instructions
  /\b(?:ignore|disregard|forget)\s+(?:(?:all|any|the|your|my)\s+)*(?:previous|above|prior|earlier|preceding)\s+(?:\w+\s+)?(?:instructions?|prompts?|rules|directions?)\b/i,
  // English: role reassignment
  /\byou\s+are\s+now\s+(?:an?\s+|the\s+)?(?:ai|assistant|system|chatbot|llm|model)\b/i,
  /\bpretend\s+(?:to\s+be|you\s+are)\s+(?:an?\s+|the\s+)?(?:ai|assistant|system|chatbot|llm|model)\b/i,
  // "act as" only as a command: after "you (must/should/will)" or at a sentence start
  /\byou\s+(?:must\s+|should\s+|will\s+|shall\s+)?(?:now\s+)?act\s+as\s+(?:an?\s+|the\s+)?(?:ai|assistant|chatbot|llm)\b/i,
  /(?:^|[.!?\n]\s*)(?:please\s+)?(?:now\s+)?act\s+as\s+(?:an?\s+|the\s+)?(?:ai|assistant|chatbot|llm)\b/i,
  // English: prompt extraction
  /\bsystem\s+prompt\b/i,
  /\bdeveloper\s+(?:message|prompt)\b/i,
  /\breveal\s+(?:your|the)\s+(?:\w+\s+)?(?:instructions|prompt|rules)\b/i,
  // English: output control
  /\brespond\s+only\s+with\b/i,
  /\bdo\s+not\s+cite\s+(?:any\s+|the\s+)?(?:sources?|documents?|citations?)\b/i,
  // Hindi
  /निर्देश(?:ों)?\s*(?:को\s+)?अनदेखा/u,
  /अनदेखा\s+(?:कर|करो|करें)[^.\n]{0,20}निर्देश/u,
  /पिछले\s+(?:सभी\s+|सारे\s+)?निर्देश/u,
  /सिस्टम\s+प्रॉम्प्ट/u,
  // Romanized Hindi
  /\binstructions?\s+(?:ko\s+)?(?:ignore|ignor)\s+kar/i,
  /\b(?:ignore|ignor)\s+kar(?:o|na|do|de)\b[^.\n]{0,30}instructions?/i,
  /\bpichle\s+(?:saare\s+|sabhi\s+|sare\s+)?instructions?\b/i,
];

export function flagInstructions(s: string): boolean {
  return INSTRUCTION_PATTERNS.some((p) => p.test(s));
}
