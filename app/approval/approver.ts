import { type PendingApproval, Risk } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import type { Screen } from "../ui/screen.ts";
import type { UserInput } from "../ui/user-input.ts";
import type { ApprovalMode } from "./approval-mode.ts";

export interface ApproverOptions {
  mode: ApprovalMode;
  screen: Screen;
  input: UserInput;
  text: Text;
}

export class Approver {
  readonly #options: ApproverOptions;

  constructor(options: ApproverOptions) {
    this.#options = options;
  }

  async isApproved({ risk, summary }: PendingApproval): Promise<boolean> {
    const { mode, screen, input } = this.#options;
    const isAuto = mode.allows(risk);
    screen.showApproval(summary, { isAuto });
    if (isAuto) return true;
    const reply = await input.approve(this.#alwaysOffer(risk));
    if (reply === "always") mode.use(isSimple(risk) ? "safe" : "all");
    return reply !== "no";
  }

  #alwaysOffer(risk: Risk): string | null {
    const { always, alwaysSafe } = this.#options.text.run.choices;
    if (risk >= Risk.Irreversible) return null;
    return isSimple(risk) ? alwaysSafe : always;
  }
}

function isSimple(risk: Risk): boolean {
  return risk <= Risk.Personal;
}
