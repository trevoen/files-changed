export type FileChange = {
  added: number
  removed: number
  // Raw bytes (base64) of what the file is compared against: for a row from
  // git the last commit, otherwise the file before Claude first touched it;
  // null when they could not be read (over 4 MiB), so undo is unavailable and
  // counts accumulate per edit.
  baseline: string | null
  isNew: boolean
  // Set on a row that comes from the repository's git status: its root folder.
  gitRoot?: string
  // On a row from git that Claude also changed: the file before Claude's first
  // change, which the band's Undo puts back.
  claude?: { baseline: string | null; isNew: boolean }
  // False for a file Claude changed that the band does not list (outside the
  // repository, or ignored by git); missing means listed.
  shown?: boolean
}

export type Changes = Record<string, FileChange>

// Files from git the person kept, by path, with the file's modification time
// when kept: listed again once the file changes.
export type Kept = Record<string, number>

// Kept with the conversation, so a resume finds the folder holding the band's
// files and originals even when it runs under another session id.
export type Saved = { dir: string }

declare module 'claude-code' {
  interface PluginState {
    'files-changed': { tracked: Changes; isOpen: boolean; saved: Saved; keptGit: Kept }
  }
}
