import { mkdirSync } from "node:fs";
import { Harness, jsonlSink, SqliteStore } from "../src/index.ts";
import { ApprovalMode, askAboutRisks } from "./approval/approval-mode.ts";
import { Approver } from "./approval/approver.ts";
import { ChatWindow } from "./chat/chat-window.ts";
import { Conversation } from "./chat/conversation.ts";
import { Menus } from "./chat/menus.ts";
import { pastChats } from "./history/chats.ts";
import { BackgroundLearner } from "./memory/background-learner.ts";
import { Learner } from "./memory/learner.ts";
import { MemoryFile } from "./memory/memory-file.ts";
import { RememberedNotes } from "./memory/remembered-notes.ts";
import { displayName } from "./models/display-name.ts";
import { modelFor } from "./models/provider-model.ts";
import { SwitchModel } from "./models/switch-model.ts";
import { UsageMeter } from "./quota/usage-meter.ts";
import { SandboxChoice } from "./sandbox/choice.ts";
import type { Settings } from "./settings.ts";
import type { Text } from "./text/en.ts";
import { fileHelper } from "./tools/file-helper.ts";
import { fileTools } from "./tools/files.ts";
import { historyTools } from "./tools/history.ts";
import { mcpTools } from "./tools/mcp.ts";
import { memoryTools } from "./tools/memory.ts";
import { orderTools } from "./tools/orders.ts";
import { sandboxTools } from "./tools/sandbox.ts";
import { webTools } from "./tools/web.ts";
import { PlainInput } from "./ui/plain-input.ts";
import { resultNotes } from "./ui/result-notes.ts";
import { RichInput } from "./ui/rich-input.ts";
import { Screen } from "./ui/screen.ts";
import type { UserInput } from "./ui/user-input.ts";
import { UndoLog } from "./workspace/undo-log.ts";
import { Workspace } from "./workspace/workspace.ts";

const DATA_FOLDER = "data";
const APP_FOLDER = ".";
const WORKSPACE_FOLDER = "workspace";
const MEMORY_PATH = "MEMORY.md";
const LEARNED_PATH = "LEARNED.md";
const MCP_PATH = "mcp.json";
const LOG_PATH = `${DATA_FOLDER}/live.jsonl`;
const ACTOR = "me";
const SUMMARY = { atChars: 150_000, keepChars: 40_000 };
const LIMITS = { maxToolChars: 60_000 };

export async function createChatWindow(settings: Settings): Promise<ChatWindow> {
  const { text, credentials, webSearchKey, isLearningOn } = settings;
  mkdirSync(DATA_FOLDER, { recursive: true });

  const screen = new Screen(process.stdout, text);
  const model = createModel(settings, screen);
  const store = new SqliteStore(`${DATA_FOLDER}/live.db`);
  const log = jsonlSink(LOG_PATH);
  const chats = () => pastChats(store, LOG_PATH, ACTOR);

  const workspace = new Workspace(WORKSPACE_FOLDER, APP_FOLDER);
  const undo = new UndoLog(`${DATA_FOLDER}/undo`);
  const memory = new MemoryFile(MEMORY_PATH);
  const learned = new MemoryFile(LEARNED_PATH);
  const notes = new RememberedNotes(memory, learned);
  const sandbox = new SandboxChoice(`${DATA_FOLDER}/sandbox.json`);
  const approvalMode = new ApprovalMode(`${DATA_FOLDER}/approval.json`);

  const filesInWorkspace = fileTools(workspace, undo, text);
  const fromServers = await mcpTools(MCP_PATH, text);
  const currentTools = () => [
    ...historyTools(chats, text),
    ...orderTools(text),
    ...filesInWorkspace,
    fileHelper(model, filesInWorkspace, [log]),
    ...memoryTools(memory, learned, text),
    ...(webSearchKey ? webTools(webSearchKey, text) : []),
    ...(sandbox.isOn ? sandboxTools(workspace, text) : []),
    ...fromServers.tools,
  ];
  const createHarness = () => new Harness({
    model,
    tools: currentTools(),
    policy: askAboutRisks,
    hooks: resultNotes(text.notes, (note) => screen.noteResult(note)),
    store,
    context: notes.context,
    summary: SUMMARY,
    sinks: [log, (event) => screen.showEvent(event)],
    limits: LIMITS,
    system: text.systemPrompt(new Date()),
  });

  const isInteractive = process.stdin.isTTY && process.stdout.isTTY;
  const input = createInput(text, isInteractive);
  const approver = new Approver({ mode: approvalMode, screen, input, text });
  const conversation = new Conversation({ createHarness, approver, chats, notes, workspace, screen, input, text, actor: ACTOR });
  const menus = new Menus({ model, credentials, workspace, approvalMode, sandbox, screen, input, text });
  const learner = new Learner({ chats, ask: (request) => model.askQuietly(request), memory, learned, progressPath: `${DATA_FOLDER}/learned.json` });
  const backgroundLearner = new BackgroundLearner({ learner, log, text, actor: ACTOR, isOn: isLearningOn });

  return new ChatWindow({
    conversation, menus, backgroundLearner, approvalMode, screen, input, isInteractive,
    startProblems: fromServers.problems,
    commandContext: { model, credentials, memories: [memory, learned], undo, hasWebSearch: webSearchKey !== null, text },
  });
}

function createInput(text: Text, isInteractive: boolean): UserInput {
  if (!isInteractive) return new PlainInput(process.stdin, process.stdout, text);
  const input: UserInput = new RichInput(process.stdin, process.stdout, text, () => {
    input.close();
    process.exit();
  });
  return input;
}

function createModel({ credentials, isThinking, text }: Settings, screen: Screen): SwitchModel {
  const meter = new UsageMeter(`${DATA_FOLDER}/usage.db`, new Map(credentials.map(({ name, dailyTokens }) => [name, dailyTokens])));
  const models = new Map(credentials.map((credential) => [credential.name, modelFor(credential, { isThinking })]));
  const names = [...models.keys()];
  return new SwitchModel(models, meter, text.keys, (from, to, reason) => screen.showSwitch(displayName(from, names), displayName(to, names), reason));
}
