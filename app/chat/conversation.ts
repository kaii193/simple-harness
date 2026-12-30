import { Conflict, type Harness } from "../../src/index.ts";
import type { Approver } from "../approval/approver.ts";
import type { PastChat } from "../history/chats.ts";
import type { RememberedNotes } from "../memory/remembered-notes.ts";
import type { Text } from "../text/en.ts";
import { printableLine } from "../tools/printable.ts";
import type { Screen } from "../ui/screen.ts";
import { paint } from "../ui/theme.ts";
import type { UserInput } from "../ui/user-input.ts";
import { fit } from "../ui/width.ts";
import { attachedImages } from "../workspace/attached-images.ts";
import type { Workspace } from "../workspace/workspace.ts";

const MAX_TITLE_WIDTH = 50;
const APP_FOLDER = ".";

export interface ConversationOptions {
  createHarness: () => Harness;
  approver: Approver;
  chats: () => Promise<PastChat[]>;
  notes: RememberedNotes;
  workspace: Workspace;
  screen: Screen;
  input: UserInput;
  text: Text;
  actor: string;
}

export class Conversation {
  readonly #options: ConversationOptions;
  #harness: Harness;
  #sessionId: string | undefined;

  constructor(options: ConversationOptions) {
    this.#options = options;
    this.#harness = options.createHarness();
  }

  reloadTools(): void {
    this.#harness = this.#options.createHarness();
  }

  startOver(): void {
    this.#sessionId = undefined;
    this.#openCleanScreen();
  }

  async ask(question: string): Promise<void> {
    const { screen, text } = this.#options;
    try {
      await this.#answer(question);
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      screen.line(paint.warning(`  ! ${text.commands.busyChat}`));
    }
  }

  async resume(): Promise<void> {
    const { screen } = this.#options;
    const chat = await this.#pickedChat();
    if (!chat) return;
    this.#sessionId = chat.sessionId;
    this.#openCleanScreen();
    screen.line();
    screen.showQuestion(chat.questions.at(-1) ?? "");
    screen.showAnswer(chat.lastAnswer);
  }

  async #answer(question: string): Promise<void> {
    const { screen, approver, actor } = this.#options;
    const interruption = new AbortController();
    const options = { actor, signal: interruption.signal, onText: (piece: string) => screen.showText(piece) };
    const asked = { text: question, images: this.#imagesIn(question) };
    const previous = this.#sessionId;

    screen.startRun();
    let result = await this.#watched(interruption, () => previous
      ? this.#harness.send(previous, asked, options)
      : this.#harness.run(asked, options));
    while (result.approval) {
      const { sessionId, approval } = result;
      const isAccepted = await approver.isApproved(approval);
      screen.startThinking();
      result = await this.#watched(interruption, () => this.#harness.answer(sessionId, approval.id, isAccepted, options));
    }
    await this.#watched(interruption, () => screen.showEnd(result));
    this.#sessionId = result.sessionId;
  }

  async #watched<T>(interruption: AbortController, run: () => Promise<T>): Promise<T> {
    const { screen, input } = this.#options;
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
  }

  #imagesIn(question: string) {
    const { workspace, screen, text: { run } } = this.#options;
    const { images, names, refused } = attachedImages(question, [workspace.root, APP_FOLDER]);
    if (names.length) screen.line(paint.quiet(`  · ${run.attached(printableLine(names.join(", ")))}`));
    if (refused.length) screen.line(paint.warning(`  ! ${run.notAttached(printableLine(refused.join(", ")))}`));
    return images;
  }

  async #pickedChat(): Promise<PastChat | undefined> {
    const { chats, screen, input, text: { commands } } = this.#options;
    const others = (await chats()).filter(({ sessionId }) => sessionId !== this.#sessionId);
    if (!others.length) {
      screen.line(`  ${commands.noChats}`);
      return undefined;
    }
    screen.line(`  ${paint.strong(commands.pickChat)}`);
    const chosen = await input.pick(others.map((chat) => this.#rowOf(chat)));
    return chosen === null ? undefined : others[chosen];
  }

  #rowOf({ title, questions, lastUsed }: PastChat): string {
    const { text } = this.#options;
    const time = lastUsed?.toLocaleString(text.locale, { dateStyle: "short", timeStyle: "short" }) ?? "";
    return text.commands.chat(fit(printableLine(title), MAX_TITLE_WIDTH), questions.length, time);
  }

  #openCleanScreen(): void {
    const { notes, screen } = this.#options;
    notes.startChat();
    screen.clear();
    screen.line();
    screen.welcome();
  }
}
