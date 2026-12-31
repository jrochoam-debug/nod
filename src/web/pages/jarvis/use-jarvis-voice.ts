import { useCallback, useEffect, useRef, useState } from 'react';
import {
  dedupeTranscriptWords,
  isIncompleteSpanishUtterance,
  jarvisIncompleteGraceMs,
  languageCodeForVoice,
  parseVoiceCommands,
  type JarvisSpeechEngine,
  type JarvisVoiceOutput,
} from '../../../shared/jarvis';
import { apiResponse } from '../../lib/api';

function pickBestSpanishBrowserVoice(): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  const es = voices.filter((v) => v.lang.toLowerCase().startsWith('es'));
  if (!es.length) return null;
  const localEs = es.filter((v) => v.localService);
  const pool = localEs.length ? localEs : es;
  return (
    pool.find((v) => /natural|neural/i.test(v.name)) ??
    pool.find((v) => v.lang.toLowerCase() === 'es-co') ??
    pool.find((v) => /es[-_](mx|419|us|co)/i.test(v.lang)) ??
    pool.find((v) => /es[-_]es/i.test(v.lang)) ??
    pool[0] ??
    null
  );
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}
interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
}
interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export interface UseJarvisVoiceOptions {
  engine: JarvisSpeechEngine;
  voiceOutput: JarvisVoiceOutput;
  silenceSeconds: number;
  dictationMode: boolean;
  isActiveWindow: boolean;
  speechConfigured: boolean;
  selectedVoice: string | null;
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  onSendMessage(text: string): Promise<void>;
  onFallbackToLocal?(): void;
}

export function useJarvisVoice({
  engine,
  voiceOutput,
  silenceSeconds,
  dictationMode,
  isActiveWindow,
  speechConfigured,
  selectedVoice,
  draft,
  setDraft,
  onSendMessage,
  onFallbackToLocal,
}: UseJarvisVoiceOptions) {
  const [micOpen, setMicOpen] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [transcribingLocal, setTranscribingLocal] = useState(false);
  const [silenceProgress, setSilenceProgress] = useState(0);
  const [silenceHeld, setSilenceHeld] = useState(false);
  const [spokenCaption, setSpokenCaption] = useState('');
  const [revealedCaption, setRevealedCaption] = useState('');
  const [voiceError, setVoiceError] = useState('');

  const audioLevelRef = useRef(0);
  const micOpenRef = useRef(false);
  const speakingRef = useRef(false);
  const resumeMicAfterSpeakRef = useRef(false);
  const hadVoiceRef = useRef(false);
  const heldRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const committedDraftRef = useRef('');
  const lastInterimRef = useRef('');
  const acceptedFinalsRef = useRef(new Set<string>());
  const silenceDeadlineRef = useRef<number | null>(null);
  const silenceTotalMsRef = useRef<number>(silenceSeconds * 1000);
  const silenceTimerRef = useRef<number | null>(null);

  const engineRef = useRef(engine);
  engineRef.current = engine;
  const voiceOutputRef = useRef(voiceOutput);
  voiceOutputRef.current = voiceOutput;
  const silenceSecRef = useRef(silenceSeconds);
  silenceSecRef.current = silenceSeconds;
  const dictationRef = useRef(dictationMode);
  dictationRef.current = dictationMode;
  const activeWindowRef = useRef(isActiveWindow);
  activeWindowRef.current = isActiveWindow;
  const speechConfiguredRef = useRef(speechConfigured);
  speechConfiguredRef.current = speechConfigured;
  const selectedVoiceRef = useRef(selectedVoice);
  selectedVoiceRef.current = selectedVoice;
  const onSendRef = useRef(onSendMessage);
  onSendRef.current = onSendMessage;
  const onFallbackRef = useRef(onFallbackToLocal);
  onFallbackRef.current = onFallbackToLocal;

  // Mic audio analysis refs
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micAnalyserRafRef = useRef<number | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const localChunksRef = useRef<Blob[]>([]);
  const localVoiceActiveRef = useRef(false);
  const localSilenceStartRef = useRef<number | null>(null);
  const stoppingMicIntentRef = useRef<'send' | 'pause' | 'cancel' | null>(null);

  // TTS playback queue refs
  const ttsQueueRef = useRef<Array<{ text: string; voice?: string | null; audioUrl?: string }>>([]);
  const ttsRunningRef = useRef(false);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsUrlRef = useRef<string | null>(null);
  const ttsMeterRafRef = useRef<number | null>(null);
  const ttsSharedCtxRef = useRef<AudioContext | null>(null);
  const ttsSourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const ttsAnalyserNodeRef = useRef<AnalyserNode | null>(null);
  const ttsUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const ttsCaptionTimerRef = useRef<number | null>(null);
  const micResumeTimerRef = useRef<number | null>(null);

  const unlockAudio = useCallback(() => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      if (!ttsSharedCtxRef.current || ttsSharedCtxRef.current.state === 'closed') {
        ttsSharedCtxRef.current = new AudioCtx();
      }
      if (ttsSharedCtxRef.current.state === 'suspended') {
        void ttsSharedCtxRef.current.resume().catch(() => {});
      }
    } catch {}
  }, []);

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearInterval(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    silenceDeadlineRef.current = null;
    setSilenceProgress(0);
  }, []);

  const stopMicHardware = useCallback(() => {
    if (micAnalyserRafRef.current !== null) {
      window.cancelAnimationFrame(micAnalyserRafRef.current);
      micAnalyserRafRef.current = null;
    }
    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {}
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {}
    }
    mediaRecorderRef.current = null;
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) track.stop();
      micStreamRef.current = null;
    }
    if (micAudioCtxRef.current) {
      void micAudioCtxRef.current.close().catch(() => {});
      micAudioCtxRef.current = null;
    }
    if (!speakingRef.current) audioLevelRef.current = 0;
  }, []);

  const triggerSendFromVoice = useCallback(
    async (explicitText?: string) => {
      clearSilenceTimer();
      heldRef.current = false;
      setSilenceHeld(false);
      const raw = (explicitText ?? draftRef.current).trim();
      const cleaned = dedupeTranscriptWords(raw);
      hadVoiceRef.current = false;
      committedDraftRef.current = '';
      lastInterimRef.current = '';
      acceptedFinalsRef.current.clear();
      if (!cleaned) return;
      setDraft('');
      await onSendRef.current(cleaned);
    },
    [clearSilenceTimer, setDraft],
  );

  const armSilenceCountdown = useCallback(
    (currentText: string) => {
      clearSilenceTimer();
      if (!micOpenRef.current || dictationRef.current || heldRef.current) return;
      const trimmed = currentText.trim();
      if (!trimmed || !hadVoiceRef.current) return;
      const baseMs = silenceSecRef.current * 1000;
      const extraMs = isIncompleteSpanishUtterance(trimmed) ? jarvisIncompleteGraceMs : 0;
      const totalMs = baseMs + extraMs;
      silenceTotalMsRef.current = totalMs;
      const started = performance.now();
      silenceDeadlineRef.current = started + totalMs;
      silenceTimerRef.current = window.setInterval(() => {
        if (!micOpenRef.current || heldRef.current || dictationRef.current) {
          clearSilenceTimer();
          return;
        }
        const now = performance.now();
        const deadline = silenceDeadlineRef.current;
        if (!deadline) return;
        const progress = Math.min(1, Math.max(0, (now - started) / silenceTotalMsRef.current));
        setSilenceProgress(progress);
        if (now >= deadline) {
          clearSilenceTimer();
          void triggerSendFromVoice();
        }
      }, 60);
    },
    [clearSilenceTimer, triggerSendFromVoice],
  );

  const transcribeLocalBlob = useCallback(
    async (blob: Blob, autoSendAfter: boolean) => {
      if (!blob.size || !activeWindowRef.current) return;
      setTranscribingLocal(true);
      setVoiceError('');
      try {
        const form = new FormData();
        form.append('file', blob, 'jarvis.webm');
        form.append('language', languageCodeForVoice(selectedVoiceRef.current));
        const res = await apiResponse('/api/jarvis/transcribe', {
          method: 'POST',
          body: form,
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error || 'No se pudo transcribir con Whisper local.');
        }
        const data = (await res.json()) as { text?: string };
        const rawText = dedupeTranscriptWords((data.text ?? '').trim());
        if (!rawText) return;
        hadVoiceRef.current = true;
        const cmd = parseVoiceCommands(rawText);
        const combined = dedupeTranscriptWords(
          [committedDraftRef.current, cmd.cleaned].filter(Boolean).join(' '),
        );
        committedDraftRef.current = combined;
        setDraft(combined);
        if (cmd.action === 'hold') {
          heldRef.current = true;
          setSilenceHeld(true);
          clearSilenceTimer();
          return;
        }
        if (cmd.action === 'send') {
          await triggerSendFromVoice(combined);
          return;
        }
        if (autoSendAfter && !dictationRef.current && !heldRef.current && combined) {
          await triggerSendFromVoice(combined);
        }
      } catch (error) {
        setVoiceError(
          error instanceof Error ? error.message : 'No se pudo transcribir con Whisper local.',
        );
      } finally {
        setTranscribingLocal(false);
      }
    },
    [clearSilenceTimer, setDraft, triggerSendFromVoice],
  );

  const startLocalWhisperCapture = useCallback(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    micStreamRef.current = stream;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    micAudioCtxRef.current = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);

    const mimeType =
      ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find((t) =>
        MediaRecorder.isTypeSupported(t),
      ) ?? '';
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    mediaRecorderRef.current = recorder;
    localChunksRef.current = [];
    localVoiceActiveRef.current = false;
    localSilenceStartRef.current = null;

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) localChunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      const chunks = localChunksRef.current.splice(0);
      const intent = stoppingMicIntentRef.current;
      stoppingMicIntentRef.current = null;
      if (!chunks.length || intent === 'cancel' || intent === 'pause') return;
      if (!localVoiceActiveRef.current && !hadVoiceRef.current) return;
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      void transcribeLocalBlob(blob, !dictationRef.current);
    };
    recorder.start(250);

    const pollMeter = () => {
      if (!micOpenRef.current || !micAudioCtxRef.current) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const sample of data) {
        const v = (sample - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      const level = Math.min(1, rms * 5.2);
      if (!speakingRef.current) audioLevelRef.current = level;

      if (rms > 0.025) {
        localVoiceActiveRef.current = true;
        hadVoiceRef.current = true;
        localSilenceStartRef.current = null;
        setSilenceProgress(0);
      } else if (localVoiceActiveRef.current && !dictationRef.current && !heldRef.current) {
        const now = performance.now();
        localSilenceStartRef.current ??= now;
        const elapsed = now - localSilenceStartRef.current;
        const limitMs = silenceSecRef.current * 1000;
        setSilenceProgress(Math.min(1, elapsed / limitMs));
        if (elapsed >= limitMs && mediaRecorderRef.current?.state === 'recording') {
          localVoiceActiveRef.current = false;
          localSilenceStartRef.current = null;
          setSilenceProgress(0);
          stoppingMicIntentRef.current = 'send';
          mediaRecorderRef.current.stop();
          if (micOpenRef.current) {
            window.setTimeout(() => {
              if (micOpenRef.current && !speakingRef.current && micStreamRef.current) {
                try {
                  const next = mimeType
                    ? new MediaRecorder(micStreamRef.current, { mimeType })
                    : new MediaRecorder(micStreamRef.current);
                  next.ondataavailable = recorder.ondataavailable;
                  next.onstop = recorder.onstop;
                  mediaRecorderRef.current = next;
                  next.start(250);
                } catch {}
              }
            }, 120);
          }
        }
      }
      micAnalyserRafRef.current = window.requestAnimationFrame(pollMeter);
    };
    micAnalyserRafRef.current = window.requestAnimationFrame(pollMeter);
  }, [transcribeLocalBlob]);

  const startMicAudioMeter = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      micAudioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const poll = () => {
        if (!micOpenRef.current || !micAudioCtxRef.current) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const sample of data) {
          const v = (sample - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        if (!speakingRef.current) audioLevelRef.current = Math.min(1, rms * 5.2);
        micAnalyserRafRef.current = window.requestAnimationFrame(poll);
      };
      micAnalyserRafRef.current = window.requestAnimationFrame(poll);
    } catch {
      // SpeechRecognition can still operate even if secondary level meter fails
    }
  }, []);

  const startChromeRecognition = useCallback(async () => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      onFallbackRef.current?.();
      await startLocalWhisperCapture();
      return;
    }
    await startMicAudioMeter();
    const recognition = new Ctor();
    recognition.lang = 'es-CO';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognitionRef.current = recognition;

    recognition.onresult = (event) => {
      if (!micOpenRef.current || speakingRef.current || !activeWindowRef.current) return;
      let interim = '';
      let finalChunk = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (!res) continue;
        const transcript = (res[0]?.transcript ?? '').trim();
        if (!transcript) continue;
        if (res.isFinal) {
          const dedupeKey = `${i}:${transcript.toLowerCase()}`;
          if (acceptedFinalsRef.current.has(dedupeKey)) continue;
          acceptedFinalsRef.current.add(dedupeKey);
          finalChunk = [finalChunk, transcript].filter(Boolean).join(' ');
        } else {
          interim = [interim, transcript].filter(Boolean).join(' ');
        }
      }
      if (finalChunk || interim) {
        hadVoiceRef.current = true;
      }
      if (finalChunk) {
        const cleanedChunk = dedupeTranscriptWords(finalChunk);
        const cmd = parseVoiceCommands(cleanedChunk);
        const nextCommitted = dedupeTranscriptWords(
          [committedDraftRef.current, cmd.cleaned].filter(Boolean).join(' '),
        );
        committedDraftRef.current = nextCommitted;
        lastInterimRef.current = '';
        setDraft(nextCommitted);

        if (cmd.action === 'hold') {
          heldRef.current = true;
          setSilenceHeld(true);
          clearSilenceTimer();
          return;
        }
        if (cmd.action === 'send') {
          void triggerSendFromVoice(nextCommitted);
          return;
        }
        armSilenceCountdown(nextCommitted);
      } else if (interim) {
        lastInterimRef.current = dedupeTranscriptWords(interim);
        const live = dedupeTranscriptWords(
          [committedDraftRef.current, lastInterimRef.current].filter(Boolean).join(' '),
        );
        setDraft(live);
        clearSilenceTimer();
      }
    };

    recognition.onerror = (event) => {
      if (event.error === 'aborted' || event.error === 'no-speech') return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setVoiceError('Permite el acceso al micrófono en Chrome para usar JARVIS por voz.');
        micOpenRef.current = false;
        setMicOpen(false);
        stopMicHardware();
        return;
      }
      // Fallback to local Whisper on network/audio-capture issues
      stopMicHardware();
      if (micOpenRef.current) {
        onFallbackRef.current?.();
        void startLocalWhisperCapture().catch(() => {
          setVoiceError('El reconocimiento de Chrome falló y Whisper local no está descargado.');
          micOpenRef.current = false;
          setMicOpen(false);
        });
      }
    };

    recognition.onend = () => {
      if (
        micOpenRef.current &&
        !speakingRef.current &&
        activeWindowRef.current &&
        recognitionRef.current === recognition
      ) {
        acceptedFinalsRef.current.clear();
        try {
          recognition.start();
        } catch {}
      }
    };

    recognition.start();
  }, [
    armSilenceCountdown,
    clearSilenceTimer,
    setDraft,
    startLocalWhisperCapture,
    startMicAudioMeter,
    stopMicHardware,
    triggerSendFromVoice,
  ]);

  const openMicrophone = useCallback(async () => {
    if (!activeWindowRef.current || micOpenRef.current) return;
    unlockAudio();
    setVoiceError('');
    committedDraftRef.current = draftRef.current.trim();
    lastInterimRef.current = '';
    acceptedFinalsRef.current.clear();
    hadVoiceRef.current = false;
    heldRef.current = false;
    setSilenceHeld(false);
    micOpenRef.current = true;
    setMicOpen(true);
    try {
      if (engineRef.current === 'local') {
        await startLocalWhisperCapture();
      } else {
        await startChromeRecognition();
      }
    } catch (error) {
      micOpenRef.current = false;
      setMicOpen(false);
      stopMicHardware();
      setVoiceError(
        error instanceof Error
          ? error.message
          : 'No se pudo abrir el micrófono. Revisa los permisos en Chrome.',
      );
    }
  }, [startChromeRecognition, startLocalWhisperCapture, stopMicHardware]);

  const closeMicrophone = useCallback(
    (mode: 'user' | 'pause' | 'silent' = 'user') => {
      clearSilenceTimer();
      const wasOpen = micOpenRef.current;
      micOpenRef.current = false;
      setMicOpen(false);
      heldRef.current = false;
      setSilenceHeld(false);

      if (mode === 'user' && wasOpen && engineRef.current === 'local') {
        stoppingMicIntentRef.current = localVoiceActiveRef.current ? 'send' : 'cancel';
        stopMicHardware();
        return;
      }

      stoppingMicIntentRef.current = mode === 'pause' ? 'pause' : 'cancel';
      stopMicHardware();

      if (mode === 'user' && wasOpen && hadVoiceRef.current && !dictationRef.current) {
        const textToSend = dedupeTranscriptWords(draftRef.current.trim());
        if (textToSend) {
          void triggerSendFromVoice(textToSend);
        }
      }
      if (mode !== 'pause') {
        hadVoiceRef.current = false;
      }
    },
    [clearSilenceTimer, stopMicHardware, triggerSendFromVoice],
  );

  const scheduleMicResume = useCallback(() => {
    if (micResumeTimerRef.current !== null) {
      window.clearTimeout(micResumeTimerRef.current);
      micResumeTimerRef.current = null;
    }
    if (!resumeMicAfterSpeakRef.current || !activeWindowRef.current) return;
    resumeMicAfterSpeakRef.current = false;
    // Brief cooldown avoids picking up tail speaker echo on Windows laptops
    micResumeTimerRef.current = window.setTimeout(() => {
      micResumeTimerRef.current = null;
      if (activeWindowRef.current && !speakingRef.current && !ttsRunningRef.current) {
        void openMicrophone();
      }
    }, 500);
  }, [openMicrophone]);

  // Stop ONLY speech output, never the running task
  const stopSpeaking = useCallback(() => {
    ttsQueueRef.current = [];
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    if (micResumeTimerRef.current !== null) {
      window.clearTimeout(micResumeTimerRef.current);
      micResumeTimerRef.current = null;
    }
    if (ttsCaptionTimerRef.current !== null) {
      window.clearInterval(ttsCaptionTimerRef.current);
      ttsCaptionTimerRef.current = null;
    }
    if (ttsMeterRafRef.current !== null) {
      window.cancelAnimationFrame(ttsMeterRafRef.current);
      ttsMeterRafRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    ttsUtteranceRef.current = null;
    if (ttsSourceNodeRef.current) {
      try {
        ttsSourceNodeRef.current.disconnect();
      } catch {}
      ttsSourceNodeRef.current = null;
    }
    if (ttsAnalyserNodeRef.current) {
      try {
        ttsAnalyserNodeRef.current.disconnect();
      } catch {}
      ttsAnalyserNodeRef.current = null;
    }
    if (ttsAudioRef.current) {
      ttsAudioRef.current.onended = null;
      ttsAudioRef.current.onerror = null;
      ttsAudioRef.current.ontimeupdate = null;
      ttsAudioRef.current.pause();
      ttsAudioRef.current.removeAttribute('src');
      ttsAudioRef.current.load();
      ttsAudioRef.current = null;
    }
    if (ttsUrlRef.current) {
      URL.revokeObjectURL(ttsUrlRef.current);
      ttsUrlRef.current = null;
    }
    ttsRunningRef.current = false;
    speakingRef.current = false;
    setSpeaking(false);
    audioLevelRef.current = 0;

    scheduleMicResume();
  }, [scheduleMicResume]);

  const pumpTtsQueue = useCallback(async () => {
    const canBrowserSpeak =
      voiceOutputRef.current === 'browser' &&
      typeof window !== 'undefined' &&
      'speechSynthesis' in window;
    if (
      ttsRunningRef.current ||
      !activeWindowRef.current ||
      (!canBrowserSpeak && !speechConfiguredRef.current)
    )
      return;
    const next = ttsQueueRef.current.shift();
    if (!next) {
      speakingRef.current = false;
      setSpeaking(false);
      audioLevelRef.current = 0;
      scheduleMicResume();
      return;
    }

    ttsRunningRef.current = true;
    // Pause mic while speaking to prevent echo
    if (micOpenRef.current) {
      resumeMicAfterSpeakRef.current = true;
      closeMicrophone('pause');
    }

    const controller = new AbortController();
    ttsAbortRef.current = controller;
    setSpokenCaption(next.text);
    setRevealedCaption('');

    try {
      if (canBrowserSpeak) {
        const synth = window.speechSynthesis;
        const utter = new SpeechSynthesisUtterance(next.text);
        const spanishVoice = pickBestSpanishBrowserVoice();
        if (spanishVoice) {
          utter.voice = spanishVoice;
          utter.lang = spanishVoice.lang;
        } else {
          utter.lang = 'es-CO';
        }
        utter.rate = 1.03;
        utter.pitch = 1;
        ttsUtteranceRef.current = utter;

        speakingRef.current = true;
        setSpeaking(true);

        const words = next.text.split(/\s+/).filter(Boolean);
        let boundarySeen = false;
        let fallbackWordIdx = 1;
        setRevealedCaption(words[0] ?? next.text);

        const startAt = performance.now();
        const tickPulse = () => {
          if (!speakingRef.current || ttsUtteranceRef.current !== utter) return;
          const t = (performance.now() - startAt) * 0.0085;
          audioLevelRef.current = 0.34 + 0.25 * Math.abs(Math.sin(t) * Math.cos(t * 0.67));
          ttsMeterRafRef.current = window.requestAnimationFrame(tickPulse);
        };
        ttsMeterRafRef.current = window.requestAnimationFrame(tickPulse);

        utter.onboundary = (event) => {
          boundarySeen = true;
          const idx = typeof event.charIndex === 'number' ? event.charIndex : 0;
          if (idx > 0) {
            const sliceEnd = next.text.indexOf(' ', idx);
            const shown = sliceEnd > 0 ? next.text.slice(0, sliceEnd) : next.text;
            setRevealedCaption(shown);
          }
        };

        ttsCaptionTimerRef.current = window.setInterval(() => {
          if (boundarySeen || !words.length) return;
          fallbackWordIdx = Math.min(words.length, fallbackWordIdx + 1);
          setRevealedCaption(words.slice(0, fallbackWordIdx).join(' '));
        }, 260);

        await new Promise<void>((resolve) => {
          let settled = false;
          let startDelayTimer: number | null = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (startDelayTimer !== null) window.clearTimeout(startDelayTimer);
            setRevealedCaption(next.text);
            resolve();
          };
          const safety = window.setTimeout(finish, Math.max(8_000, next.text.length * 120));
          utter.onend = () => {
            window.clearTimeout(safety);
            finish();
          };
          utter.onerror = (event) => {
            window.clearTimeout(safety);
            const code = event?.error;
            if (code && code !== 'canceled' && code !== 'interrupted') {
              setVoiceError(
                code === 'not-allowed'
                  ? 'Chrome bloqueó el sonido. Haz clic en «Probar sonido» o permite Sonido en el ícono a la izquierda de la dirección web.'
                  : `No se pudo reproducir la voz del navegador (${code}). Revisa el volumen de Windows o prueba «Probar sonido».`,
              );
            }
            finish();
          };
          controller.signal.addEventListener(
            'abort',
            () => {
              window.clearTimeout(safety);
              try {
                synth.cancel();
              } catch {}
              finish();
            },
            { once: true },
          );
          const beginSpeak = () => {
            if (settled || controller.signal.aborted) return;
            try {
              if (synth.paused) synth.resume();
              synth.speak(utter);
            } catch {
              window.clearTimeout(safety);
              finish();
            }
          };
          try {
            // Avoid Chrome bug where synchronous cancel() immediately before speak() drops the new utterance
            if (synth.speaking || synth.pending) {
              synth.cancel();
              startDelayTimer = window.setTimeout(beginSpeak, 60);
            } else {
              beginSpeak();
            }
          } catch {
            window.clearTimeout(safety);
            finish();
          }
        });
      } else {
        let playbackUrl = next.audioUrl ?? '';
        if (!playbackUrl) {
          const response = await apiResponse('/api/jarvis/speak', {
            method: 'POST',
            body: JSON.stringify({
              text: next.text,
              voice: next.voice ?? selectedVoiceRef.current,
            }),
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error('speech_failed');
          }
          const blob = await response.blob();
          controller.signal.throwIfAborted();
          playbackUrl = URL.createObjectURL(blob);
          ttsUrlRef.current = playbackUrl;
        }

        const audio = new Audio(playbackUrl);
        ttsAudioRef.current = audio;

        speakingRef.current = true;
        setSpeaking(true);

        // Only connect Web Audio analyser if the shared AudioContext is actively running.
        // Never route HTMLAudioElement through a suspended AudioContext (which mutes playback in Chrome).
        let analyserAttached = false;
        try {
          const ctx = ttsSharedCtxRef.current;
          if (ctx && ctx.state === 'suspended') {
            await Promise.race([
              ctx.resume().catch(() => {}),
              new Promise<void>((resolve) => window.setTimeout(resolve, 120)),
            ]);
          }
          if (ctx && ctx.state === 'running') {
            const src = ctx.createMediaElementSource(audio);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            src.connect(analyser);
            analyser.connect(ctx.destination);
            ttsSourceNodeRef.current = src;
            ttsAnalyserNodeRef.current = analyser;
            analyserAttached = true;
            const buf = new Uint8Array(analyser.fftSize);
            const tickAudio = () => {
              if (!speakingRef.current || ttsAudioRef.current !== audio) return;
              analyser.getByteTimeDomainData(buf);
              let sum = 0;
              for (const sample of buf) {
                const v = (sample - 128) / 128;
                sum += v * v;
              }
              audioLevelRef.current = Math.min(1, Math.sqrt(sum / buf.length) * 4.5);
              ttsMeterRafRef.current = window.requestAnimationFrame(tickAudio);
            };
            ttsMeterRafRef.current = window.requestAnimationFrame(tickAudio);
          }
        } catch {
          analyserAttached = false;
        }

        if (!analyserAttached) {
          const startAt = performance.now();
          const tickFallback = () => {
            if (!speakingRef.current || ttsAudioRef.current !== audio) return;
            const t = (performance.now() - startAt) * 0.008;
            audioLevelRef.current = 0.34 + 0.22 * Math.abs(Math.sin(t) * Math.cos(t * 0.63));
            ttsMeterRafRef.current = window.requestAnimationFrame(tickFallback);
          };
          ttsMeterRafRef.current = window.requestAnimationFrame(tickFallback);
        }

        const words = next.text.split(/\s+/).filter(Boolean);
        audio.ontimeupdate = () => {
          if (!words.length) return;
          const duration =
            Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 1;
          const ratio = Math.min(1, Math.max(0.08, audio.currentTime / duration));
          const visibleCount = Math.max(1, Math.ceil(words.length * ratio));
          setRevealedCaption(words.slice(0, visibleCount).join(' '));
        };

        await new Promise<void>((resolve) => {
          audio.onended = () => {
            setRevealedCaption(next.text);
            resolve();
          };
          audio.onerror = () => {
            setRevealedCaption(next.text);
            resolve();
          };
          void audio.play().catch((playErr) => {
            if (playErr instanceof DOMException && playErr.name === 'NotAllowedError') {
              setVoiceError(
                'Chrome bloqueó el sonido automático. Haz clic en el núcleo para activarlo.',
              );
            }
            setRevealedCaption(next.text);
            resolve();
          });
        });
      }
    } catch {
      // Keep written text cleanly even if speech synthesis fails or is aborted
      setRevealedCaption(next.text);
    } finally {
      if (ttsCaptionTimerRef.current !== null) {
        window.clearInterval(ttsCaptionTimerRef.current);
        ttsCaptionTimerRef.current = null;
      }
      if (ttsMeterRafRef.current !== null) {
        window.cancelAnimationFrame(ttsMeterRafRef.current);
        ttsMeterRafRef.current = null;
      }
      if (ttsSourceNodeRef.current) {
        try {
          ttsSourceNodeRef.current.disconnect();
        } catch {}
        ttsSourceNodeRef.current = null;
      }
      if (ttsAnalyserNodeRef.current) {
        try {
          ttsAnalyserNodeRef.current.disconnect();
        } catch {}
        ttsAnalyserNodeRef.current = null;
      }
      if (ttsUrlRef.current) {
        URL.revokeObjectURL(ttsUrlRef.current);
        ttsUrlRef.current = null;
      }
      ttsUtteranceRef.current = null;
      ttsAudioRef.current = null;
      ttsAbortRef.current = null;
      ttsRunningRef.current = false;
      if (activeWindowRef.current && ttsQueueRef.current.length > 0) {
        void pumpTtsQueue();
      } else {
        speakingRef.current = false;
        setSpeaking(false);
        audioLevelRef.current = 0;
        scheduleMicResume();
      }
    }
  }, [closeMicrophone, scheduleMicResume]);

  const speakText = useCallback(
    (text: string, options?: { interrupt?: boolean; voice?: string | null; audioUrl?: string }) => {
      const clean = text.trim();
      if (!clean || !activeWindowRef.current) return;
      const canBrowserSpeak =
        voiceOutputRef.current === 'browser' &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window;
      if (!canBrowserSpeak && !speechConfiguredRef.current) {
        setSpokenCaption(clean);
        setRevealedCaption(clean);
        return;
      }
      if (options?.interrupt) {
        stopSpeaking();
      }
      ttsQueueRef.current.push({
        text: clean,
        voice: options?.voice,
        audioUrl: options?.audioUrl,
      });
      void pumpTtsQueue();
    },
    [pumpTtsQueue, stopSpeaking],
  );

  // Warm browser speechSynthesis voices list on mount
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.getVoices();
  }, []);

  // Immediately stop mic & voice when another window takes over
  useEffect(() => {
    if (!isActiveWindow) {
      resumeMicAfterSpeakRef.current = false;
      closeMicrophone('silent');
      stopSpeaking();
    }
  }, [closeMicrophone, isActiveWindow, stopSpeaking]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      resumeMicAfterSpeakRef.current = false;
      if (micResumeTimerRef.current !== null) {
        window.clearTimeout(micResumeTimerRef.current);
        micResumeTimerRef.current = null;
      }
      clearSilenceTimer();
      stopMicHardware();
      stopSpeaking();
      if (ttsSharedCtxRef.current && ttsSharedCtxRef.current.state !== 'closed') {
        void ttsSharedCtxRef.current.close().catch(() => {});
        ttsSharedCtxRef.current = null;
      }
    };
  }, [clearSilenceTimer, stopMicHardware, stopSpeaking]);

  return {
    micOpen,
    speaking,
    transcribingLocal,
    silenceProgress,
    silenceHeld,
    spokenCaption,
    revealedCaption,
    voiceError,
    audioLevelRef,
    unlockAudio,
    openMicrophone,
    closeMicrophone,
    stopSpeaking,
    speakText,
    clearSilenceTimer,
    resetVoiceDraftState() {
      clearSilenceTimer();
      hadVoiceRef.current = false;
      heldRef.current = false;
      committedDraftRef.current = '';
      lastInterimRef.current = '';
      acceptedFinalsRef.current.clear();
      setSilenceHeld(false);
    },
  };
}
