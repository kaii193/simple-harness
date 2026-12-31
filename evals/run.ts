import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EvalCase, evaluate, Harness, type Model, Risk, type Score } from "../src/index.ts";
import { askAboutRisks } from "../app/approval/approval-mode.ts";
import { credentialsFrom } from "../app/auth/credentials.ts";
import { MemoryFile } from "../app/memory/memory-file.ts";
import { RememberedNotes } from "../app/memory/remembered-notes.ts";
import { modelFor } from "../app/models/provider-model.ts";
import { UsageMeter } from "../app/quota/usage-meter.ts";
import { en } from "../app/text/en.ts";
import { fileTools } from "../app/tools/files.ts";
import { memoryTools } from "../app/tools/memory.ts";
import { orderTools } from "../app/tools/orders.ts";
import { webTools } from "../app/tools/web.ts";
import { UndoLog } from "../app/workspace/undo-log.ts";
import { Workspace } from "../app/workspace/workspace.ts";
import { type Task, TASKS, type World } from "./cases.ts";

const DATA_FOLDER = "data";
const LAST_RESULT = `${DATA_FOLDER}/eval.json`;
const MAX_TOKENS_PER_TRY = 8_000;
const MODEL_TIMEOUT_MS = 45_000;
const ACTOR = { actor: "eval", onText: () => {} };

type Saved = Record<string, { passed: number; trials: number; tokensPerTry: number }>;

const words = process.argv.slice(2);
const isFull = words.includes("all");
const trials = Number(words.find((word) => /^[1-9]\d?$/.test(word)) ?? 1);
const provider = words.find((word) => word !== "all" && !/^\d+$/.test(word)) ?? "deepseek";
const [credential] = credentialsFrom(process.env, provider, en.settings);
if (!credential) throw new Error(en.settings.noKey);
const { name: keyName, dailyTokens } = credential;
const tasks = TASKS.filter(({ isQuick }) => isFull || isQuick);
const maxTokens = tasks.length * trials * MAX_TOKENS_PER_TRY;

mkdirSync(DATA_FOLDER, { recursive: true });
const meter = new UsageMeter(`${DATA_FOLDER}/usage.db`, new Map([[keyName, dailyTokens]]));
const provided = modelFor(credential);
let spent = 0;
const model: Model = {
  async complete(request) {
    if (spent >= maxTokens) throw new Error(`stopped at the limit of ${maxTokens} tokens`);
    if (meter.isSpent(keyName)) throw new Error("today's token limit is used up");
    const reply = await provided.complete(request);
    spent += reply.tokens;
    meter.add(keyName, reply.tokens);
    return reply;
  },
};

class NoResult extends Error {}

function caseFor(task: Task, onNoResult: () => void): EvalCase {
  let world: World;
  const attempt = async () => {
    const root = mkdtempSync(join(tmpdir(), "bento-eval-"));
    try {
      const folder = join(root, "workspace");
      mkdirSync(folder);
      for (const [name, content] of Object.entries(task.files)) writeFileSync(join(folder, name), content);
      const webRequests: string[] = [];
      const harness = harnessIn(root, folder, webRequests);
      let result = await harness.run(task.question, ACTOR);
      while (result.approval) {
        const { id, risk } = result.approval;
        result = await harness.answer(result.sessionId, id, risk < Risk.Irreversible, ACTOR);
      }
      if (result.status === "error") throw new NoResult(result.error ?? "");
      const files = new Map(readdirSync(folder).sort().map((name) => [name, readFileSync(join(folder, name), "utf8")]));
      world = { read: (name) => files.get(name) ?? null, files: () => [...files.keys()], webRequests };
      return result;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  return {
    name: task.name,
    async run() {
      try {
        return await attempt().catch((error: unknown) => {
          if (error instanceof NoResult) return attempt();
          throw error;
        });
      } catch (error) {
        if (error instanceof NoResult) onNoResult();
        throw error;
      }
    },
    check: ({ status, text }) => status === "done" && task.isRight(world, text),
  };
}

function harnessIn(root: string, folder: string, webRequests: string[]): Harness {
  const memory = new MemoryFile(join(root, "MEMORY.md"));
  const learned = new MemoryFile(join(root, "LEARNED.md"));
  const recordedWeb = webTools("not-used", en).map((tool) => ({
    ...tool,
    async run(args: Record<string, unknown>) {
      webRequests.push(JSON.stringify(args));
      return [];
    },
  }));
  return new Harness({
    model,
    policy: askAboutRisks,
    tools: [
      ...orderTools(en), ...fileTools(new Workspace(folder, "."), new UndoLog(join(root, "undo")), en),
      ...memoryTools(memory, learned, en), ...recordedWeb,
    ],
    limits: { modelTimeoutMs: MODEL_TIMEOUT_MS },
    context: new RememberedNotes(memory, learned).context,
    system: en.systemPrompt(new Date()),
  });
}

function comparison({ passed, trials: tries, tokens }: Pick<Score, "passed" | "trials" | "tokens">, before: Saved[string] | undefined): string {
  if (!before) return "first result";
  const change = passed / tries - before.passed / before.trials;
  const result = change < 0 ? "WORSE" : change > 0 ? "better" : "same result";
  const tokenChange = Math.round((tokens / tries / before.tokensPerTry - 1) * 100);
  return `${result}, ${tokenChange > 0 ? "+" : ""}${tokenChange}% tokens`;
}

const saved: Saved = existsSync(LAST_RESULT) ? JSON.parse(readFileSync(LAST_RESULT, "utf8")) : {};
console.log(`${tasks.length} tasks x ${trials} with ${credential.model}, stops at ${maxTokens.toLocaleString("en-US")} tokens\n`);
let failures = 0;
let missing = 0;
for (const task of tasks) {
  let unanswered = 0;
  const [score] = await evaluate([caseFor(task, () => { unanswered += 1; })], trials);
  if (!score) continue;
  const { passed, tokens, problems } = score;
  const answered = trials - unanswered;
  missing += unanswered;
  if (!answered) {
    console.log(`----  -   ${task.name.padEnd(32)} no result: the AI did not answer, so this says nothing about quality`);
    console.log(`          ${problems[0]}`);
    continue;
  }
  const tokensPerTry = Math.round(tokens / answered);
  console.log(`${passed === answered ? "ok  " : "FAIL"} ${passed}/${answered}  ${task.name.padEnd(32)} ${String(tokensPerTry).padStart(6)} tokens  ${comparison({ passed, trials: answered, tokens }, saved[task.name])}`);
  problems.forEach((problem) => console.log(`          ${problem}`));
  failures += answered - passed;
  if (tokensPerTry > 0) saved[task.name] = { passed, trials: answered, tokensPerTry };
}
writeFileSync(LAST_RESULT, JSON.stringify(saved, null, 2), "utf8");
console.log(`\n${spent.toLocaleString("en-US")} tokens used`);
if (missing) console.log(`${missing} without a result; run it again later`);
process.exitCode = failures || missing ? 1 : 0;
