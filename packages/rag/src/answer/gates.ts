export function decideGate(
  topRerank: number | null,
  t: { abstainBelow: number; answerAbove: number },
): "abstain" | "judge" | "answer" {
  if (topRerank === null) return "judge"; // reranker fell back: no calibrated score
  if (topRerank < t.abstainBelow) return "abstain";
  if (topRerank >= t.answerAbove) return "answer";
  return "judge";
}
