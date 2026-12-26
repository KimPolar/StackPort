const storageKey = "stackport.terminal.outputDirectory.v1";

type OutputExtension = "txt" | "ansi" | "log" | "zip";

// Only a folder selected by the user belongs in preferences. Treat damaged
// entries as unset and leave the final destination checks to NewFile.
function validDirectory(value: unknown): value is string {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return false;
  return /^(?:[a-z]:[\\/]|\/(?!\/)|[\\/]{2}[^.?\\/][^\\/]*[\\/][^\\/]+)/i.test(value);
}

export function readTerminalOutputDirectory(): string {
  try {
    const directory = localStorage.getItem(storageKey);
    return validDirectory(directory) ? directory : "";
  } catch {
    return "";
  }
}

export function saveTerminalOutputDirectory(directory: string): boolean {
  try {
    if (directory === "") localStorage.removeItem(storageKey);
    else if (validDirectory(directory)) localStorage.setItem(storageKey, directory);
    else return false;
    return true;
  } catch {
    return false;
  }
}

// Use the same time for all formats in a single dialog. Never put the
// connection, project or terminal title in a suggested filename.
export function terminalOutputPath(directory: string, extension: OutputExtension, openedAt: Date): string {
  if (!validDirectory(directory)) return "";
  const separator = /[\\/]$/.test(directory) ? "" : directory.includes("\\") ? "\\" : "/";
  const kind = extension === "zip" ? "session" : "terminal";
  const timestamp = openedAt.toISOString().replace(/[-:.]/g, "");
  return directory + separator + "stackport-" + kind + "-" + timestamp + "." + extension;
}
