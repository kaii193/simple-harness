import type { ApprovalMode } from "../approval/approval-mode.ts";
import { type CommandContext, commandRows, runCommand } from "../commands.ts";
import type { BackgroundLearner } from "../memory/background-learner.ts";
import { printableLine } from "../tools/printable.ts";
import type { Screen } from "../ui/screen.ts";
import { paint } from "../ui/theme.ts";
import type { UserInput } from "../ui/user-input.ts";
import type { Conversation } from "./conversation.ts";
import type { Menus } from "./menus.ts";

const NAME_AND_ARGUMENT = /^(\S+)\s*([\s\S]*)$/;

interface WindowCommand {
  run: (argument: string) => void | Promise<void>;
  takesArgument?: boolean;
  isHidden?: boolean;
}

export interface ChatWindowOptions {
  conversation: Conversation;
  menus: Menus;
  backgroundLearner: BackgroundLearner;
  approvalMode: ApprovalMode;
  screen: Screen;
  input: UserInput;
  isInteractive: boolean;
  startProblems: readonly string[];
  commandContext: CommandContext;
}

export class ChatWindow {
  readonly #options: ChatWindowOptions;
  readonly #commands: ReadonlyMap<string, WindowCommand>;

  constructor(options: ChatWindowOptions) {
    this.#options = options;
    const { conversation, menus } = options;
    this.#commands = new Map<string, WindowCommand>([
      ["exit", { run: () => this.#quit(), isHidden: true }],
      ["/exit", { run: () => this.#quit(), isHidden: true }],
      ["/clear", { run: () => conversation.startOver(), isHidden: true }],
      ["/resume", { run: () => conversation.resume() }],
      ["/model", { run: () => menus.chooseModel() }],
      ["/auto", { run: () => menus.chooseApprovalMode() }],
      ["/sandbox", { run: () => this.#chooseSandbox() }],
      ["/workspace", { run: (folder) => menus.chooseWorkspace(folder), takesArgument: true }],
    ]);
  }

  async run(): Promise<never> {
    const { screen, startProblems, backgroundLearner } = this.#options;
    screen.line();
    screen.welcome();
    startProblems.forEach((problem) => screen.line(paint.warning(`  ! ${problem}`)));
    backgroundLearner.learnNow();
    for (;;) {
      screen.line();
      this.#showLessons();
      const typed = await this.#typed();
      if (typed) await this.#handle(typed);
    }
  }

  async #typed(): Promise<string> {
    const { input, approvalMode, commandContext: { text } } = this.#options;
    const typed = await input.ask({
      footer: () => text.input.footer(approvalMode.current),
      commands: commandRows(text),
      onToggleAuto: () => approvalMode.useNext(),
    });
    return typed === null ? this.#quit() : typed.trim();
  }

  async #handle(typed: string): Promise<void> {
    const { conversation, backgroundLearner, screen, isInteractive, commandContext } = this.#options;
    const [, name = "", argument = ""] = NAME_AND_ARGUMENT.exec(typed) ?? [];
    const named = this.#commands.get(name);
    const command = argument && !named?.takesArgument ? undefined : named;

    if (isInteractive && !command?.isHidden) screen.showQuestion(typed);
    if (command) return command.run(argument);
    if (typed.startsWith("/")) return screen.line(await runCommand(typed, commandContext));
    await conversation.ask(typed);
    backgroundLearner.learnWhenIdle();
  }

  async #chooseSandbox(): Promise<void> {
    const { menus, conversation } = this.#options;
    const { isChanged } = await menus.chooseSandbox();
    if (isChanged) conversation.reloadTools();
  }

  #showLessons(): void {
    const { backgroundLearner, screen } = this.#options;
    const lessons = backgroundLearner.takeLessons();
    if (!lessons.length) return;
    lessons.forEach((lesson) => screen.line(paint.quiet(`  · ${printableLine(lesson)}`)));
    screen.line();
  }

  #quit(): never {
    this.#options.input.close();
    process.exit();
  }
}
