import {
  jarvisDefaultSilenceSeconds,
  jarvisMaxSilenceSeconds,
  jarvisMinSilenceSeconds,
  type JarvisSpeechEngine,
  type JarvisVoiceOutput,
} from '../../../shared/jarvis';
import { readUiPreference, writeUiPreference } from '../../lib/ui-preferences';

export function readJarvisSpeechEngine(): JarvisSpeechEngine {
  return readUiPreference('nod.jarvis.speech-engine') === 'local' ? 'local' : 'chrome';
}

export function writeJarvisSpeechEngine(engine: JarvisSpeechEngine) {
  writeUiPreference('nod.jarvis.speech-engine', engine);
  window.dispatchEvent(new CustomEvent('nod:jarvis-speech-engine', { detail: { engine } }));
}

export function readJarvisVoiceOutput(): JarvisVoiceOutput {
  return readUiPreference('nod.jarvis.voice-output') === 'server' ? 'server' : 'browser';
}

export function writeJarvisVoiceOutput(output: JarvisVoiceOutput) {
  writeUiPreference('nod.jarvis.voice-output', output);
}

export function readJarvisSilenceSeconds(): number {
  const raw = Number(readUiPreference('nod.jarvis.silence-seconds'));
  if (!Number.isFinite(raw)) return jarvisDefaultSilenceSeconds;
  return Math.min(jarvisMaxSilenceSeconds, Math.max(jarvisMinSilenceSeconds, Math.round(raw)));
}

export function writeJarvisSilenceSeconds(seconds: number) {
  const clamped = Math.min(
    jarvisMaxSilenceSeconds,
    Math.max(jarvisMinSilenceSeconds, Math.round(seconds)),
  );
  writeUiPreference('nod.jarvis.silence-seconds', String(clamped));
  return clamped;
}

export function readJarvisDictationMode(): boolean {
  return readUiPreference('nod.jarvis.dictation-mode') === 'true';
}

export function writeJarvisDictationMode(enabled: boolean) {
  writeUiPreference('nod.jarvis.dictation-mode', enabled ? 'true' : 'false');
}
