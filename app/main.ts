import { createChatWindow } from "./create-chat-window.ts";
import { type Settings, settingsFrom } from "./settings.ts";

function settingsOrExit(): Settings {
  try {
    return settingsFrom(process.env, process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const chatWindow = await createChatWindow(settingsOrExit());
await chatWindow.run();
