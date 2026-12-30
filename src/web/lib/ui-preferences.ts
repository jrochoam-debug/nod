type UiPreference =
  | 'nod.side-panel'
  | 'nod.sidebar-width'
  | 'nod.chat-layout'
  | 'nod.artifact-width'
  | 'nod.artifacts-view'
  | 'nod.artifacts-sort'
  | 'nod.trace-open'
  | 'nod.trace-width'
  | 'nod.jarvis.speech-engine'
  | 'nod.jarvis.voice-output'
  | 'nod.jarvis.silence-seconds'
  | 'nod.jarvis.dictation-mode'
  | `nod.feedback.discovery.${string}`
  | `nod.feedback.report.${string}`
  | `nod.panel-first.${string}`;

export function readUiPreference(key: UiPreference) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeUiPreference(key: UiPreference, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {}
}
