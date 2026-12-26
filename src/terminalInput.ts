const storageKey = "stackport.terminal.input.v1";
export const pasteDelays = [0, 3, 5, 10] as const;
export type PasteDelay = typeof pasteDelays[number];

export function pasteDelay(value: unknown): PasteDelay {
  return pasteDelays.find(delay => delay === value) ?? 0;
}

export type TerminalInputSettings = {
  copyOnSelect: boolean;
  rightClickPaste: boolean;
  confirmEveryPaste: boolean;
  pasteDelay: PasteDelay;
  backspace: "default" | "bs";
  deleteKey: "default" | "del";
  homeEnd: "default" | "tilde" | "readline";
};

export const defaultTerminalInput: TerminalInputSettings = {
  copyOnSelect: false, rightClickPaste: false, confirmEveryPaste: false, pasteDelay: 0,
  backspace: "default", deleteKey: "default", homeEnd: "default",
};

function normalize(value: unknown): TerminalInputSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...defaultTerminalInput };
  const get = (name: keyof TerminalInputSettings) => Object.getOwnPropertyDescriptor(value, name)?.value;
  const homeEnd = get("homeEnd");
  return {
    copyOnSelect: get("copyOnSelect") === true,
    rightClickPaste: get("rightClickPaste") === true,
    confirmEveryPaste: get("confirmEveryPaste") === true,
    pasteDelay: pasteDelay(get("pasteDelay")),
    backspace: get("backspace") === "bs" ? "bs" : "default",
    deleteKey: get("deleteKey") === "del" ? "del" : "default",
    homeEnd: homeEnd === "tilde" || homeEnd === "readline" ? homeEnd : "default",
  };
}

export function readTerminalInput(): TerminalInputSettings {
  try {
    return normalize(JSON.parse(localStorage.getItem(storageKey) ?? "null"));
  } catch {
    return { ...defaultTerminalInput };
  }
}

export function saveTerminalInput(settings: TerminalInputSettings): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(normalize(settings)));
    return true;
  } catch {
    return false;
  }
}

type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "isComposing">;

// Leave modified keys, the default cursor mapping and IME composition to xterm.
export function mapTerminalKey(event: Key, settings: TerminalInputSettings): string | undefined {
  if (event.isComposing || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
  if (event.key === "Backspace" && settings.backspace === "bs") return "\b";
  if (event.key === "Delete" && settings.deleteKey === "del") return "\x7f";
  if (event.key === "Home" || event.key === "End") {
    const home = event.key === "Home";
    if (settings.homeEnd === "tilde") return home ? "\x1b[1~" : "\x1b[4~";
    if (settings.homeEnd === "readline") return home ? "\x01" : "\x05";
  }
}
