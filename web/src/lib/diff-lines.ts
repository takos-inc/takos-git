import type { DiffHunk, DiffLine, FileDiff } from "../api/types.ts";

export function diffHunkHeader(hunk: DiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}

/** Keep deleted-line comments on the original side of the actual Worker diff. */
export function reviewLineTarget(line: DiffLine): { side: "LEFT" | "RIGHT"; line: number } | null {
  if (line.type === "delete") {
    return line.oldLineNumber != null ? { side: "LEFT", line: line.oldLineNumber } : null;
  }
  return line.newLineNumber != null ? { side: "RIGHT", line: line.newLineNumber } : null;
}

const MODE_NAMES: Record<string, string> = { "100755": "executable", "120000": "symlink", "160000": "submodule" };

/** Names a changed mode or a non-regular entry, which line hunks alone do not reveal. */
export function fileModeNote(file: Pick<FileDiff, "oldMode" | "newMode">): string | null {
  const name = (mode: string) => MODE_NAMES[mode] ?? "file";
  const { oldMode, newMode } = file;
  if (oldMode && newMode && oldMode !== newMode) return `${name(oldMode)} → ${name(newMode)}`;
  const mode = newMode ?? oldMode;
  return mode && MODE_NAMES[mode] ? MODE_NAMES[mode]! : null;
}
