export type FileChange = {
  added: number
  removed: number
  // Raw bytes (base64) of the file before Claude first touched it this session;
  // null when they could not be read (over 4 MiB), so undo is unavailable and
  // counts accumulate per edit.
  baseline: string | null
  isNew: boolean
}

export type Changes = Record<string, FileChange>

// Kept with the conversation, so a resume finds the folder holding the band's
// files and originals even when it runs under another session id.
export type Saved = { dir: string }

declare module 'claude-code' {
  interface PluginState {
    'files-changed': { tracked: Changes; isOpen: boolean; saved: Saved }
  }
}
