import { mkdirSync } from "node:fs";
import { Conflict, Harness, jsonlSink, type PendingApproval, SqliteStore } from "../src/index.ts";
import { ALWAYS_ASK, ApprovalMode, isSafe, MODES } from "./approval/approval-mode.ts";
import { credentialsFrom, webSearchKeyFrom } from "./auth/credentials.ts";
import { type CommandContext, commandRows, runCommand } from "./commands.ts";
import { pastChats } from "./history/chats.ts";
import { Learner } from "./memory/learner.ts";
import { MemoryFile } from "./memory/memory-file.ts";
import { RememberedNotes } from "./memory/remembered-notes.ts";
import { displayName } from "./models/display-name.ts";
import { modelFor } from "./models/provider-model.ts";
import { SwitchModel } from "./models/switch-model.ts";
import { UsageMeter } from "./quota/usage-meter.ts";
import { SandboxChoice } from "./sandbox/choice.ts";
import { en } from "./text/en.ts";
import { textFrom } from "./text/language.ts";
import { fileHelper } from "./tools/file-helper.ts";
import { fileTools } from "./tools/files.ts";
import { historyTools } from "./tools/history.ts";
import { mcpTools } from "./tools/mcp.ts";
import { memoryTools } from "./tools/memory.ts";
import { orderTools } from "./tools/orders.ts";
import { printableLine } from "./tools/printable.ts";
import { sandboxTools } from "./tools/sandbox.ts";
import { webTools } from "./tools/web.ts";
import { PlainInput } from "./ui/plain-input.ts";
import { resultNotes } from "./ui/result-notes.ts";
import { RichInput } from "./ui/rich-input.ts";
import { Screen } from "./ui/screen.ts";
import { paint } from "./ui/theme.ts";
import { fit } from "./ui/width.ts";
import { attachedImages } from "./workspace/attached-images.ts";
import { UndoLog } from "./workspace/undo-log.ts";
import { Workspace } from "./workspace/workspace.ts";

const DATA_FOLDER = "data";
const WORKSPACE_FOLDER = "workspace";
const MEMORY_PATH = "MEMORY.md";
const LEARNED_PATH = "LEARNED.md";
const MCP_PATH = "mcp.json";
const LEARN_AFTER_IDLE_MS = 30_000;
const SUMMARY = { atChars: 150_000, keepChars: 40_000 };
const LOG_PATH = `${DATA_FOLDER}/live.jsonl`;
const ACTOR = "me";
const MAX_TITLE_WIDTH = 50;
const WORKSPACE_COMMAND = /^\/workspace(?:\s+|$)/;

function orExit<T>(load: () => T, explain: (reason: string) => string): T {
  try {
    return load();
  } catch (error) {
    console.error(explain(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}

const isSwitchedOn = (value: string | undefined) => value?.trim().toLowerCase() === "on";
const text = orExit(() => textFrom(process.env), en.start.failed);
const credentials = orExit(() => credentialsFrom(process.env, process.argv[2] ?? "deepseek", text.settings), text.start.failed);
const webSearchKey = webSearchKeyFrom(process.env);
const screen = new Screen(process.stdout, text);
mkdirSync(DATA_FOLDER, { recursive: true });
const meter = new UsageMeter(`${DATA_FOLDER}/usage.db`, new Map(credentials.map(({ name, dailyTokens }) => [name, dailyTokens])));
const isThinking = isSwitchedOn(process.env.DEEPSEEK_THINKING);
const model: SwitchModel = new SwitchModel(new Map(credentials.map((credential) => [credential.name, modelFor(credential, { isThinking })])), meter, text.keys,
  (from, to, reason) => screen.showSwitch(displayName(from, model.names), displayName(to, model.names), reason));
const workspace = new Workspace(WORKSPACE_FOLDER, ".");
const memory = new MemoryFile(MEMORY_PATH);
const learned = new MemoryFile(LEARNED_PATH);
const notes = new RememberedNotes(memory, learned);
const undo = new UndoLog(`${DATA_FOLDER}/undo`);
const store = new SqliteStore(`${DATA_FOLDER}/live.db`);
const earlierChats = () => pastChats(store, LOG_PATH, ACTOR);
const log = jsonlSink(LOG_PATH);
const inWorkspace = fileTools(workspace, undo, text);
const sandbox = new SandboxChoice(`${DATA_FOLDER}/sandbox.json`);
const fromServers = await mcpTools(MCP_PATH, text);
const allTools = () => [
  ...historyTools(earlierChats, text),
  ...orderTools(text), ...inWorkspace, fileHelper(model, inWorkspace, [log]), ...memoryTools(memory, learned, text),
  ...(webSearchKey ? webTools(webSearchKey, text) : []),
  ...(sandbox.isOn ? sandboxTools(workspace, text) : []),
  ...fromServers.tools,
];
const learner = new Learner({
  chats: earlierChats, ask: (request) => model.askQuietly(request), memory, learned, progressPath: `${DATA_FOLDER}/learned.json`,
});
const isLearningOn = process.env.AUTO_MEMORY?.trim().toLowerCase() !== "off";
const lessons: string[] = [];
let learnTimer: NodeJS.Timeout | undefined;
const newHarness = () => new Harness({
  model,
  tools: allTools(),
  hooks: resultNotes(text.notes, (note) => screen.noteResult(note)),
  store,
  context: notes.context,
  summary: SUMMARY,
  sinks: [log, (event) => screen.showEvent(event)],
  limits: { maxToolChars: 60_000 },
  system: text.systemPrompt(new Date()),
});
let harness = newHarness();
const context: CommandContext = { model, credentials, memories: [memory, learned], undo, hasWebSearch: webSearchKey !== null, text };
const approvalMode = new ApprovalMode(`${DATA_FOLDER}/approval.json`);
const isInteractive = process.stdin.isTTY && process.stdout.isTTY;
const input = isInteractive ? new RichInput(process.stdin, process.stdout, text, quit) : new PlainInput(process.stdin, process.stdout, text);

function quit(): never {
  input.close();
  process.exit();
}

async function isApproved({ tool, summary }: PendingApproval): Promise<boolean> {
  const isAuto = approvalMode.allows(tool);
  screen.showApproval(summary, { isAuto });
  if (isAuto) return true;
  const { always, alwaysSafe } = text.run.choices;
  const reply = await input.approve(ALWAYS_ASK.has(tool) ? null : isSafe(tool) ? alwaysSafe : always);
  if (reply === "always") approvalMode.use(isSafe(tool) ? "safe" : "all");
  return reply !== "no";
}

async function answerQuestion(question: string, previous: string | undefined): Promise<string> {
  const interruption = new AbortController();
  const options = { actor: ACTOR, signal: interruption.signal, onText: (piece: string) => screen.showText(piece) };
  const watched = async <T>(run: () => Promise<T>) => {
    const stopWatching = input.watchRun({
      onInterrupt: () => {
        interruption.abort();
        screen.stopText();
      },
      onHurry: () => screen.hurryText(),
    });
    try {
      return await run();
    } finally {
      stopWatching();
    }
  };
  const { images, names, refused } = attachedImages(question, [workspace.root, "."]);
  if (names.length) screen.line(paint.quiet(`  · ${text.run.attached(printableLine(names.join(", ")))}`));
  if (refused.length) screen.line(paint.warning(`  ! ${text.run.notAttached(printableLine(refused.join(", ")))}`));
  const asked = { text: question, images };
  screen.startRun();
  let result = await watched(() => previous ? harness.send(previous, asked, options) : harness.run(asked, options));
  while (result.approval) {
    const { sessionId, approval } = result;
    const isAccepted = await isApproved(approval);
    screen.startThinking();
    result = await watched(() => harness.answer(sessionId, approval.id, isAccepted, options));
  }
  await watched(() => screen.showEnd(result));
  return result.sessionId;
}

async function chosenChat(): Promise<string | undefined> {
  const chats = (await earlierChats()).filter(({ sessionId }) => sessionId !== current);
  if (!chats.length) {
    screen.line(`  ${text.commands.noChats}`);
    return undefined;
  }
  screen.line(`  ${paint.strong(text.commands.pickChat)}`);
  const chosen = await input.pick(chats.map(({ title, questions, lastUsed }) => {
    const time = lastUsed?.toLocaleString(text.locale, { dateStyle: "short", timeStyle: "short" }) ?? "";
    return text.commands.chat(fit(printableLine(title), MAX_TITLE_WIDTH), questions.length, time);
  }));
  const chat = chosen === null ? undefined : chats[chosen];
  if (!chat) return undefined;
  notes.startChat();
  screen.clear();
  welcome();
  screen.line();
  screen.showQuestion(chat.questions.at(-1) ?? "");
  screen.showAnswer(chat.lastAnswer);
  return chat.sessionId;
}

async function learnQuietly(): Promise<void> {
  try {
    const { added, removed } = await learner.learn();
    lessons.push(...removed.map(text.commands.unlearned), ...added.map(text.commands.learned));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await log({ at: new Date().toISOString(), kind: "learning_failed", sessionId: "", actor: ACTOR, data: { reason } });
  }
}

function learnAfter(delayMs: number): void {
  clearTimeout(learnTimer);
  if (isLearningOn) learnTimer = setTimeout(() => void learnQuietly(), delayMs);
}

async function chooseModel(): Promise<void> {
  const slots = model.status();
  screen.line(`  ${paint.strong(text.commands.pickModel)}`);
  const chosen = await input.pick(slots.map(({ name, state, isReady }) => {
    const id = credentials.find((credential) => credential.name === name)?.model ?? "";
    return `${displayName(name, model.names)} · ${id}${isReady ? "" : ` · ${state}`}`;
  }), slots.findIndex(({ isCurrent }) => isCurrent));
  const slot = chosen === null ? undefined : slots[chosen];
  if (!slot) return;
  model.use(slot.name);
  screen.line(`  ${paint.good("√")} ${text.commands.using(displayName(model.current, model.names))}`);
}

async function chooseWorkspace(typed: string): Promise<void> {
  const { commands } = text;
  const wanted = typed || await usedWorkspace();
  const problem = wanted && workspace.use(wanted);
  if (problem) {
    const reason = problem === "missing" ? commands.folderMissing(printableLine(typed)) : commands.folderOfApp;
    screen.line(paint.bad(`  × ${reason}`));
    return;
  }
  screen.line(`  ${commands.folderNow(workspace.root)}`);
  if (!typed) screen.line(paint.quiet(`  ${commands.folderHint}`));
}

async function usedWorkspace(): Promise<string | undefined> {
  const folders = workspace.used;
  if (folders.length === 1) return undefined;
  screen.line(`  ${paint.strong(text.commands.pickFolder)}`);
  const chosen = await input.pick(folders, folders.indexOf(workspace.root));
  return chosen === null ? undefined : folders[chosen];
}

async function chooseApprovalMode(): Promise<void> {
  const { pickApproval, approvalModes } = text.commands;
  screen.line(`  ${paint.strong(pickApproval)}`);
  const chosen = await input.pick(MODES.map((mode) => approvalModes[mode]), MODES.indexOf(approvalMode.current));
  const mode = chosen === null ? undefined : MODES[chosen];
  if (!mode) return;
  approvalMode.use(mode);
  screen.line(`  ${paint.good("√")} ${approvalModes[mode]}`);
}

async function chooseSandbox(): Promise<void> {
  const { commands } = text;
  screen.line(`  ${paint.strong(commands.pickSandbox)}`);
  screen.line(paint.quiet(`  ${commands.aboutSandbox}`));
  const chosen = await input.pick([commands.sandboxYes, commands.sandboxNo], sandbox.isOn ? 0 : 1);
  if (chosen === null) return;
  sandbox.make(chosen === 0);
  harness = newHarness();
  screen.line(`  ${paint.good("√")} ${sandbox.isOn ? commands.sandboxOn : commands.sandboxOff}`);
}

function welcome(): void {
  screen.line();
  screen.welcome();
}

let current: string | undefined;
welcome();
fromServers.problems.forEach((problem) => screen.line(paint.warning(`  ! ${problem}`)));
learnAfter(0);
for (;;) {
  screen.line();
  if (lessons.length) {
    lessons.splice(0).forEach((lesson) => screen.line(paint.quiet(`  · ${printableLine(lesson)}`)));
    screen.line();
  }
  const asked = await input.ask({
    footer: () => text.input.footer(approvalMode.current),
    commands: commandRows(text),
    onToggleAuto: () => approvalMode.useNext(),
  });
  const question = asked?.trim();
  if (question === undefined || question === "exit" || question === "/exit") quit();
  if (!question) continue;
  if (question === "/clear") {
    current = undefined;
    notes.startChat();
    screen.clear();
    welcome();
    continue;
  }
  if (isInteractive) screen.showQuestion(question);
  if (question === "/resume") {
    current = await chosenChat() ?? current;
    continue;
  }
  if (question === "/model") {
    await chooseModel();
    continue;
  }
  if (question === "/auto") {
    await chooseApprovalMode();
    continue;
  }
  if (question === "/sandbox") {
    await chooseSandbox();
    continue;
  }
  if (WORKSPACE_COMMAND.test(question)) {
    await chooseWorkspace(question.replace(WORKSPACE_COMMAND, ""));
    continue;
  }
  if (question.startsWith("/")) {
    screen.line(await runCommand(question, context));
    continue;
  }
  try {
    current = await answerQuestion(question, current);
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    screen.line(paint.warning(`  ! ${text.commands.busyChat}`));
  }
  learnAfter(LEARN_AFTER_IDLE_MS);
}
