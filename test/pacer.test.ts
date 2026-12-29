import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { TextPacer } from "../app/ui/text-pacer.ts";

function gapsWhenShowing(t: TestContext, words: number): { gaps: number[]; isComplete: boolean } {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = Array.from({ length: words }, (_, index) => `w${index}`).join(" ");
  const times: number[] = [];
  let now = 0;
  let shown = "";
  const pacer = new TextPacer((piece) => {
    shown += piece;
    times.push(now);
  });
  pacer.push(answer);
  void pacer.finish();
  while (shown.length < answer.length && now < 60_000) {
    now += 1;
    t.mock.timers.tick(1);
  }
  return { gaps: times.slice(1).map((time, index) => time - times[index]!), isComplete: shown === answer };
}

test("a short answer keeps the calm pace", (t) => {
  const { gaps, isComplete } = gapsWhenShowing(t, 40);
  assert.ok(isComplete);
  assert.deepEqual([...new Set(gaps)], [60]);
});

test("a long answer speeds up little by little, has a limit, and ends calmly", (t) => {
  const { gaps, isComplete } = gapsWhenShowing(t, 600);
  const total = gaps.reduce((sum, gap) => sum + gap, 0);
  const steps = gaps.slice(1).map((gap, index) => Math.abs(gap - gaps[index]!));
  assert.ok(isComplete);
  assert.equal(Math.min(...gaps), 30);
  assert.ok(Math.max(...steps) <= 1, `largest change ${Math.max(...steps)} ms`);
  assert.ok(total < 25_000, `took ${total} ms`);
  assert.ok(gaps.at(-1)! >= 55, `ended at ${gaps.at(-1)} ms`);
});
