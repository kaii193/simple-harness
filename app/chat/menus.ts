import { type ApprovalMode, MODES } from "../approval/approval-mode.ts";
import type { Credential } from "../auth/credentials.ts";
import { displayName } from "../models/display-name.ts";
import type { SwitchModel } from "../models/switch-model.ts";
import type { SandboxChoice } from "../sandbox/choice.ts";
import type { Text } from "../text/en.ts";
import { printableLine } from "../tools/printable.ts";
import type { Screen } from "../ui/screen.ts";
import { paint } from "../ui/theme.ts";
import type { UserInput } from "../ui/user-input.ts";
import type { Workspace } from "../workspace/workspace.ts";

export interface MenusOptions {
  model: SwitchModel;
  credentials: readonly Credential[];
  workspace: Workspace;
  approvalMode: ApprovalMode;
  sandbox: SandboxChoice;
  screen: Screen;
  input: UserInput;
  text: Text;
}

export class Menus {
  readonly #options: MenusOptions;

  constructor(options: MenusOptions) {
    this.#options = options;
  }

  async chooseModel(): Promise<void> {
    const { model, credentials, text: { commands } } = this.#options;
    const slots = model.status();
    const rows = slots.map(({ name, state, isReady }) => {
      const id = credentials.find((credential) => credential.name === name)?.model ?? "";
      return `${displayName(name, model.names)} · ${id}${isReady ? "" : ` · ${state}`}`;
    });
    const slot = await this.#picked(commands.pickModel, slots, rows, slots.findIndex(({ isCurrent }) => isCurrent));
    if (!slot) return;
    model.use(slot.name);
    this.#confirm(commands.using(displayName(model.current, model.names)));
  }

  async chooseApprovalMode(): Promise<void> {
    const { approvalMode, text: { commands } } = this.#options;
    const rows = MODES.map((mode) => commands.approvalModes[mode]);
    const mode = await this.#picked(commands.pickApproval, MODES, rows, MODES.indexOf(approvalMode.current));
    if (!mode) return;
    approvalMode.use(mode);
    this.#confirm(commands.approvalModes[mode]);
  }

  async chooseSandbox(): Promise<{ isChanged: boolean }> {
    const { sandbox, screen, input, text: { commands } } = this.#options;
    screen.line(`  ${paint.strong(commands.pickSandbox)}`);
    screen.line(paint.quiet(`  ${commands.aboutSandbox}`));
    const chosen = await input.pick([commands.sandboxYes, commands.sandboxNo], sandbox.isOn ? 0 : 1);
    if (chosen === null) return { isChanged: false };
    sandbox.make(chosen === 0);
    this.#confirm(sandbox.isOn ? commands.sandboxOn : commands.sandboxOff);
    return { isChanged: true };
  }

  async chooseWorkspace(typed: string): Promise<void> {
    const { workspace, screen, text: { commands } } = this.#options;
    const wanted = typed || await this.#usedWorkspace();
    const problem = wanted && workspace.use(wanted);
    if (problem) {
      const reason = problem === "missing" ? commands.folderMissing(printableLine(typed)) : commands.folderOfApp;
      screen.line(paint.bad(`  × ${reason}`));
      return;
    }
    screen.line(`  ${commands.folderNow(workspace.root)}`);
    if (!typed) screen.line(paint.quiet(`  ${commands.folderHint}`));
  }

  async #usedWorkspace(): Promise<string | undefined> {
    const { workspace, text: { commands } } = this.#options;
    const folders = workspace.used;
    if (folders.length === 1) return undefined;
    return this.#picked(commands.pickFolder, folders, folders, folders.indexOf(workspace.root));
  }

  async #picked<T>(title: string, items: readonly T[], rows: readonly string[], start: number): Promise<T | undefined> {
    const { screen, input } = this.#options;
    screen.line(`  ${paint.strong(title)}`);
    const chosen = await input.pick(rows, start);
    return chosen === null ? undefined : items[chosen];
  }

  #confirm(message: string): void {
    this.#options.screen.line(`  ${paint.good("√")} ${message}`);
  }
}
