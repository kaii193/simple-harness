import type { RunResult } from "./types.ts";

export interface EvalCase {
  name: string;
  /** Must start from a clean state every time. */
  run(): Promise<RunResult>;
  /** Look at the world or the receipts, not at the wording. */
  check(result: RunResult): boolean | Promise<boolean>;
}

export interface Score {
  name: string;
  passed: number;
  trials: number;
  tokens: number;
  problems: string[];
}

/** Models vary, so each case is run several times. */
export async function evaluate(cases: EvalCase[], trials = 3): Promise<Score[]> {
  const scores: Score[] = [];
  for (const { name, run, check } of cases) {
    const score: Score = { name, passed: 0, trials, tokens: 0, problems: [] };
    for (let trial = 0; trial < trials; trial++) {
      try {
        const result = await run();
        score.tokens += result.totalTokens;
        if (await check(result)) score.passed += 1;
        else score.problems.push(`${result.status}: ${result.error ?? result.text.slice(0, 200)}`);
      } catch (error) {
        score.problems.push(String(error));
      }
    }
    scores.push(score);
  }
  return scores;
}
