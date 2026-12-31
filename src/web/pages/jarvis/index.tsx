import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import type { AppState, Artifact, Connection, Schedule } from '../../../shared/contracts';
import {
  dedupeTranscriptWords,
  extractFirstParagraph,
  extractFirstReadySentence,
  isPaymentVoiceConfirmation,
  jarvisDefaultLocalVoice,
  jarvisMaxSilenceSeconds,
  jarvisMinSilenceSeconds,
  jarvisSummaryMaxChars,
  jarvisWaitNoticeDelayMs,
  truncateSpokenSummary,
  type JarvisCoreState,
  type JarvisSpeechEngine,
  type JarvisUsageToday,
  type JarvisVoiceOutput,
} from '../../../shared/jarvis';
import type { SpeechVoice } from '../../../shared/speech';
import { plainText } from '../../../shared/plain-text';
import type { ActiveStream } from '../../lib/streams';
import { apiResponse, errorMessage, post } from '../../lib/api';
import { ownedArtifactUrl } from '../../lib/attachment-url';
import { usePageData } from '../../hooks/use-page-data';
import { Button } from '../../ui/button';
import {
  JarvisCoreIcon,
  MicrophoneIcon,
  PaperclipIcon,
  PaperPlaneTiltIcon,
  PauseIcon,
  PlayIcon,
  StopIcon,
} from '../../ui/common-icons';
import { JarvisCore } from './jarvis-core';
import {
  AppsCard,
  ClockCard,
  ConversationCard,
  extractPendingPayments,
  RunningCard,
  ScheduledCard,
  UsageTodayCard,
  WaitingCard,
  type PendingApprovalItem,
  type PendingQuestionItem,
} from './jarvis-cards';
import {
  readJarvisDictationMode,
  readJarvisSilenceSeconds,
  readJarvisSpeechEngine,
  readJarvisVoiceOutput,
  writeJarvisDictationMode,
  writeJarvisSilenceSeconds,
  writeJarvisSpeechEngine,
  writeJarvisVoiceOutput,
} from './jarvis-prefs';
import { useJarvisVoice } from './use-jarvis-voice';
import { useJarvisWindow } from './use-jarvis-window';
import './jarvis.css';

const BrowserHandoff = lazy(() =>
  import('../../components/message/browser-handoff').then((m) => ({ default: m.BrowserHandoff })),
);
const Payment = lazy(() => import('../payment').then((m) => ({ default: m.Payment })));

interface SpeechInfo {
  transcription: boolean;
  synthesis: boolean;
  voices: readonly SpeechVoice[];
  speechVoice: string | null;
  defaultVoice?: string;
  speechReply: 'auto' | 'voice' | 'always' | 'never';
  local?: { state: string; progress?: number };
  localInput?: { state: string; progress?: number };
}

export interface JarvisPageProps {
  state: AppState | null;
  streams: Record<string, ActiveStream>;
  connected: boolean;
  refresh(): Promise<void>;
  onNavigate(path: string): void;
  onOpenVoiceSettings(): void;
}

export function JarvisPage({
  state,
  streams,
  connected,
  refresh,
  onNavigate,
  onOpenVoiceSettings,
}: JarvisPageProps) {
  const { data: schedulesData } = usePageData<Schedule[]>('/api/schedules');
  const { data: appsData } = usePageData<Connection[]>('/api/apps');
  const { data: speechData } = usePageData<SpeechInfo>('/api/speech');
  const { data: usageToday, refresh: refreshUsage } =
    usePageData<JarvisUsageToday>('/api/jarvis/usage-today');

  const [engine, setEngine] = useState<JarvisSpeechEngine>(readJarvisSpeechEngine);
  const [voiceOutput, setVoiceOutput] = useState<JarvisVoiceOutput>(readJarvisVoiceOutput);
  const [silenceSeconds, setSilenceSeconds] = useState<number>(readJarvisSilenceSeconds);
  const [dictationMode, setDictationMode] = useState<boolean>(readJarvisDictationMode);
  const [visualPaused, setVisualPaused] = useState(false);

  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Artifact[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(
    null,
  );
  const [lastResponseMs, setLastResponseMs] = useState<number | null>(null);
  const [fullscreenView, setFullscreenView] = useState<
    { kind: 'payment'; id: string } | { kind: 'browser'; turnId: string } | null
  >(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastSendTimeRef = useRef<number | null>(null);
  const waitPhraseTimerRef = useRef<number | null>(null);
  const waitPhraseSpokenRef = useRef(false);
  const spokenFirstSentenceTurnsRef = useRef(new Map<string, string>());
  const spokenMessageIdsRef = useRef(new Set<string>());
  const reportedFailedTurnsRef = useRef(new Set<string>());
  const announcedApprovalIdsRef = useRef(new Set<string>());
  const announcedQuestionIdsRef = useRef(new Set<string>());
  const announcedCompletedTasksRef = useRef(new Set<string>());
  const initializedAnnouncementsRef = useRef(false);

  // Sync engine changes made in Settings → Voice & audio
  useEffect(() => {
    const onEngine = (event: Event) => {
      const next = (event as CustomEvent<{ engine?: JarvisSpeechEngine }>).detail?.engine;
      if (next === 'chrome' || next === 'local') setEngine(next);
    };
    window.addEventListener('nod:jarvis-speech-engine', onEngine);
    return () => window.removeEventListener('nod:jarvis-speech-engine', onEngine);
  }, []);

  const messages = state?.messages ?? [];
  const tasks = state?.tasks ?? [];
  const activity = connected ? (state?.activity ?? []) : [];
  const turns = state?.turns ?? [];
  const verifications = state?.verificationRequests ?? [];
  const schedules = schedulesData ?? [];
  const connections = appsData ?? [];

  const pendingApprovals = useMemo<PendingApprovalItem[]>(() => {
    const items: PendingApprovalItem[] = [];
    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.approval && msg.approval.state === 'pending') {
        items.push({
          messageId: msg.id,
          approvalId: msg.approval.id,
          title: msg.approval.title,
          app: msg.approval.app,
          body: msg.approval.body,
        });
      }
    }
    return items;
  }, [messages]);

  const pendingQuestions = useMemo<PendingQuestionItem[]>(() => {
    const pendingSet = new Set(state?.pendingAnswerChoiceMessageIds ?? []);
    const items: PendingQuestionItem[] = [];
    for (const msg of messages) {
      if (msg.role !== 'assistant') continue;
      if (msg.answerChoicesPending || pendingSet.has(msg.id)) {
        items.push({ messageId: msg.id, text: msg.text });
      }
    }
    for (const task of tasks) {
      if (task.status === 'needs_you' && task.question) {
        const id = task.questionMessageId ?? task.id;
        if (!items.some((item) => item.messageId === id)) {
          items.push({ messageId: id, text: task.question });
        }
      }
    }
    return items;
  }, [messages, state?.pendingAnswerChoiceMessageIds, tasks]);

  const pendingPayments = useMemo(
    () => extractPendingPayments(messages, verifications),
    [messages, verifications],
  );

  const activeBrowserHandoffTurnId = useMemo(() => {
    const waitingTurn = turns.find(
      (turn) => turn.status === 'waiting' && Boolean(turn.handoffMessageId),
    );
    return waitingTurn?.id ?? null;
  }, [turns]);

  const activeStream = useMemo(
    () => Object.values(streams).find((s) => !s.botId && s.text.trim().length > 0),
    [streams],
  );

  const isNodThinking = Boolean(
    sending ||
    activity.some((item) => !item.background && !item.botId) ||
    turns.some((turn) => !turn.botId && (turn.status === 'queued' || turn.status === 'running')),
  );

  const effectiveVoice = useMemo(() => {
    if (!speechData) return null;
    if (speechData.speechVoice) return speechData.speechVoice;
    if (speechData.voices.some((v) => v.id === jarvisDefaultLocalVoice))
      return jarvisDefaultLocalVoice;
    return speechData.defaultVoice ?? null;
  }, [speechData]);

  const voiceLabel = useMemo(() => {
    if (voiceOutput === 'browser') return 'Instantánea (español · navegador)';
    if (!speechData?.synthesis) return 'Sin voz configurada';
    const match = speechData.voices.find((v) => v.id === effectiveVoice);
    if (!match) return effectiveVoice ?? 'Sin voz configurada';
    return `${match.name} · ${match.description}`;
  }, [effectiveVoice, speechData, voiceOutput]);

  const speechConfigured = Boolean(speechData?.synthesis && speechData.speechReply !== 'never');

  const voiceOutputRef = useRef(voiceOutput);
  voiceOutputRef.current = voiceOutput;
  const pendingPaymentsRef = useRef(pendingPayments);
  pendingPaymentsRef.current = pendingPayments;
  const fullscreenRef = useRef(fullscreenView);
  fullscreenRef.current = fullscreenView;
  const pendingQuestionsRef = useRef(pendingQuestions);
  pendingQuestionsRef.current = pendingQuestions;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const stateRef = useRef(state);
  stateRef.current = state;

  const stopVoiceRef = useRef<() => void>(() => {});
  const closeMicRef = useRef<() => void>(() => {});
  const speakRef = useRef<(text: string, opts?: { interrupt?: boolean }) => void>(() => {});

  const {
    isActive: isActiveWindow,
    claiming,
    takeOver,
  } = useJarvisWindow(() => {
    closeMicRef.current();
    stopVoiceRef.current();
  });

  const handleSendMessage = useCallback(
    async (rawText: string) => {
      const cleaned = dedupeTranscriptWords(rawText.trim());
      const files = attachmentsRef.current;
      if (!cleaned && !files.length) return;

      // Guard: when a Vault payment is open/pending, NEVER send bare confirmations as a new message
      const hasOpenPayment =
        fullscreenRef.current?.kind === 'payment' || pendingPaymentsRef.current.length > 0;
      if (hasOpenPayment && cleaned && isPaymentVoiceConfirmation(cleaned)) {
        const aviso =
          'Hay un pago pendiente. Toca Revisar pago para ingresar el código de seguridad de forma privada.';
        setStatusNotice({ kind: 'info', text: aviso });
        speakRef.current(aviso, { interrupt: true });
        return;
      }

      setSending(true);
      setStatusNotice(null);
      lastSendTimeRef.current = performance.now();
      waitPhraseSpokenRef.current = false;
      if (waitPhraseTimerRef.current !== null) {
        window.clearTimeout(waitPhraseTimerRef.current);
      }
      waitPhraseTimerRef.current = window.setTimeout(() => {
        if (lastSendTimeRef.current !== null && !waitPhraseSpokenRef.current) {
          waitPhraseSpokenRef.current = true;
          speakRef.current('Déjame revisar.');
        }
      }, jarvisWaitNoticeDelayMs);

      try {
        const openQuestion = pendingQuestionsRef.current.at(-1);
        const replyToMessageId =
          openQuestion && stateRef.current?.messages.some((m) => m.id === openQuestion.messageId)
            ? openQuestion.messageId
            : undefined;
        await post('/api/messages', {
          text: cleaned,
          attachmentIds: files.map((file) => file.id),
          threadId: stateRef.current?.threadId,
          channel: voiceOutputRef.current === 'browser' ? 'web:jarvis-fast' : 'web:jarvis',
          ...(replyToMessageId ? { replyToMessageId } : {}),
        });
        setDraft('');
        setAttachments([]);
        void refresh();
        void refreshUsage();
      } catch (cause) {
        if (waitPhraseTimerRef.current !== null) {
          window.clearTimeout(waitPhraseTimerRef.current);
          waitPhraseTimerRef.current = null;
        }
        lastSendTimeRef.current = null;
        setStatusNotice({ kind: 'error', text: errorMessage(cause) });
      } finally {
        setSending(false);
      }
    },
    [refresh, refreshUsage],
  );

  const voice = useJarvisVoice({
    engine,
    voiceOutput,
    silenceSeconds,
    dictationMode,
    isActiveWindow,
    speechConfigured,
    selectedVoice: effectiveVoice,
    draft,
    setDraft,
    onSendMessage: handleSendMessage,
    onFallbackToLocal: () => {
      setEngine('local');
      writeJarvisSpeechEngine('local');
      setStatusNotice({
        kind: 'info',
        text: 'Se activó Whisper local como respaldo para la escucha en español.',
      });
    },
  });

  stopVoiceRef.current = voice.stopSpeaking;
  closeMicRef.current = () => voice.closeMicrophone('silent');
  speakRef.current = voice.speakText;

  const speakText = voice.speakText;

  // Immediate first-sentence TTS as soon as streaming response has its first complete sentence
  useEffect(() => {
    if (!isActiveWindow || !activeStream) return;
    if (waitPhraseTimerRef.current !== null) {
      window.clearTimeout(waitPhraseTimerRef.current);
      waitPhraseTimerRef.current = null;
    }
    if (lastSendTimeRef.current !== null) {
      setLastResponseMs(Math.round(performance.now() - lastSendTimeRef.current));
      lastSendTimeRef.current = null;
    }
    if (spokenFirstSentenceTurnsRef.current.has(activeStream.turnId)) return;
    const firstSentence = extractFirstReadySentence(activeStream.text);
    if (!firstSentence) return;
    const spoken = truncateSpokenSummary(firstSentence, jarvisSummaryMaxChars);
    spokenFirstSentenceTurnsRef.current.set(activeStream.turnId, spoken);
    speakText(spoken);
  }, [activeStream, isActiveWindow, speakText]);

  // Speak completed replies (if not already spoken while streaming), surface failed turns, approvals, questions, and background tasks ONCE
  useEffect(() => {
    if (!state) return;
    if (!initializedAnnouncementsRef.current) {
      initializedAnnouncementsRef.current = true;
      for (const m of messages) {
        if (m.role === 'assistant') spokenMessageIdsRef.current.add(m.id);
      }
      for (const t of turns) {
        if (t.status === 'failed') reportedFailedTurnsRef.current.add(t.id);
      }
      for (const a of pendingApprovals) announcedApprovalIdsRef.current.add(a.approvalId);
      for (const q of pendingQuestions) announcedQuestionIdsRef.current.add(q.messageId);
      for (const t of tasks) {
        if (t.status === 'done' && t.closedAt) {
          announcedCompletedTasksRef.current.add(`${t.id}:${t.closedAt}`);
        }
      }
      return;
    }

    if (!isActiveWindow) return;

    // Surface any failed turn instead of staying silently stuck after "Déjame revisar"
    for (const turn of turns) {
      if (turn.status === 'failed' && !reportedFailedTurnsRef.current.has(turn.id)) {
        reportedFailedTurnsRef.current.add(turn.id);
        if (waitPhraseTimerRef.current !== null) {
          window.clearTimeout(waitPhraseTimerRef.current);
          waitPhraseTimerRef.current = null;
        }
        lastSendTimeRef.current = null;
        const msg =
          turn.error?.trim() || 'El modelo no pudo completar la respuesta. Intenta de nuevo.';
        setStatusNotice({ kind: 'error', text: msg });
        speakText('Hubo un error al procesar tu solicitud. Revisa el aviso en pantalla.');
      }
    }

    // New assistant final reply
    const latestAssistant = messages.findLast(
      (m) => m.role === 'assistant' && !m.approval && m.text.trim().length > 0,
    );
    if (latestAssistant && !spokenMessageIdsRef.current.has(latestAssistant.id)) {
      spokenMessageIdsRef.current.add(latestAssistant.id);
      if (waitPhraseTimerRef.current !== null) {
        window.clearTimeout(waitPhraseTimerRef.current);
        waitPhraseTimerRef.current = null;
      }
      if (lastSendTimeRef.current !== null) {
        setLastResponseMs(Math.round(performance.now() - lastSendTimeRef.current));
        lastSendTimeRef.current = null;
      }
      const turnId = latestAssistant.turnId ?? '';
      const summary = truncateSpokenSummary(
        extractFirstParagraph(latestAssistant.text),
        jarvisSummaryMaxChars,
      );
      if (summary) {
        const alreadySpoken = turnId ? spokenFirstSentenceTurnsRef.current.get(turnId) : undefined;
        if (!alreadySpoken) {
          const attachedAudio = latestAssistant.attachments.find((att) =>
            att.mimeType.startsWith('audio/'),
          );
          speakText(summary, {
            audioUrl:
              attachedAudio && ownedArtifactUrl(attachedAudio.url) ? attachedAudio.url : undefined,
          });
        } else if (
          summary.length > alreadySpoken.length + 12 &&
          summary.toLowerCase().startsWith(alreadySpoken.toLowerCase())
        ) {
          const remainder = summary.slice(alreadySpoken.length).trim();
          if (remainder) speakText(remainder);
        }
      }
      void refreshUsage();
    }

    // New approval alert
    for (const approval of pendingApprovals) {
      if (!announcedApprovalIdsRef.current.has(approval.approvalId)) {
        announcedApprovalIdsRef.current.add(approval.approvalId);
        speakText(`Necesito tu aprobación para ${approval.title}.`);
      }
    }

    // New question spoken aloud
    for (const q of pendingQuestions) {
      if (!announcedQuestionIdsRef.current.has(q.messageId)) {
        announcedQuestionIdsRef.current.add(q.messageId);
        const text = truncateSpokenSummary(plainText(q.text), jarvisSummaryMaxChars);
        if (text) speakText(text);
      }
    }

    // Background task completion announced strictly ONCE
    for (const task of tasks) {
      if (task.status === 'done' && task.closedAt) {
        const key = `${task.id}:${task.closedAt}`;
        if (!announcedCompletedTasksRef.current.has(key)) {
          announcedCompletedTasksRef.current.add(key);
          speakText(`Terminó la tarea en segundo plano: ${task.title}.`);
        }
      }
    }
  }, [
    isActiveWindow,
    messages,
    pendingApprovals,
    pendingQuestions,
    refreshUsage,
    speakText,
    state,
    tasks,
    turns,
  ]);

  // Auto-open fullscreen browser handoff or payment when requested by Nod
  const lastAutoHandoffRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeBrowserHandoffTurnId && lastAutoHandoffRef.current !== activeBrowserHandoffTurnId) {
      lastAutoHandoffRef.current = activeBrowserHandoffTurnId;
      setFullscreenView({ kind: 'browser', turnId: activeBrowserHandoffTurnId });
    }
  }, [activeBrowserHandoffTurnId]);

  const handleApprove = async (item: PendingApprovalItem, approved: boolean) => {
    setBusyApprovalId(item.approvalId);
    setStatusNotice(null);
    try {
      await post('/api/messages', {
        text: approved ? 'Aprobado' : 'Rechazado',
        replyToMessageId: item.messageId,
        approvalAnswer: { approvalId: item.approvalId, approved },
        threadId: state?.threadId,
        channel: 'web:jarvis',
      });
      void refresh();
    } catch (cause) {
      setStatusNotice({ kind: 'error', text: errorMessage(cause) });
    } finally {
      setBusyApprovalId(null);
    }
  };

  const handleUploadFiles = async (files: File[]) => {
    if (!files.length) return;
    setUploading(true);
    setStatusNotice(null);
    try {
      const uploaded: Artifact[] = [];
      for (const file of files) {
        const form = new FormData();
        form.append('file', file, file.name);
        const response = await apiResponse('/api/uploads', {
          method: 'POST',
          body: form,
        });
        if (!response.ok) {
          throw new Error(`No se pudo adjuntar ${file.name}.`);
        }
        uploaded.push((await response.json()) as Artifact);
      }
      setAttachments((current) => [...current, ...uploaded]);
    } catch (cause) {
      setStatusNotice({ kind: 'error', text: errorMessage(cause) });
    } finally {
      setUploading(false);
    }
  };

  const handleStartFresh = async () => {
    voice.stopSpeaking();
    voice.resetVoiceDraftState();
    setDraft('');
    setAttachments([]);
    setFullscreenView(null);
    setStatusNotice(null);
    if (waitPhraseTimerRef.current !== null) {
      window.clearTimeout(waitPhraseTimerRef.current);
      waitPhraseTimerRef.current = null;
    }
    try {
      await post('/api/messages', {
        text: '/clear',
        threadId: state?.threadId,
        channel: 'web:jarvis',
      });
      await refresh();
      setStatusNotice({ kind: 'info', text: 'Conversación reiniciada y pendientes cancelados.' });
    } catch (cause) {
      setStatusNotice({ kind: 'error', text: errorMessage(cause) });
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (files.length) {
      event.preventDefault();
      void handleUploadFiles(files);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      voice.unlockAudio();
      voice.resetVoiceDraftState();
      void handleSendMessage(draft);
    }
  };

  const coreState: JarvisCoreState = voice.speaking
    ? 'speaking'
    : isNodThinking || voice.transcribingLocal
      ? 'thinking'
      : voice.micOpen
        ? 'listening'
        : 'idle';

  const runningActive =
    tasks.some((t) => t.status === 'working' || t.status === 'queued') ||
    activity.some((a) => !a.botId);
  const waitingActive =
    pendingApprovals.length > 0 ||
    pendingQuestions.length > 0 ||
    pendingPayments.length > 0 ||
    Boolean(activeBrowserHandoffTurnId);
  const scheduledActive = schedules.some((s) => s.enabled);
  const usageActive = Boolean(
    usageToday && (usageToday.runs > 0 || usageToday.spentUsd > 0 || usageToday.planUsd > 0),
  );
  const appsActive = connections.some((c) => c.status === 'connected');
  const convoActive = messages.length > 0 || Boolean(activeStream);

  const modelLabel = state?.configuration.model
    ? `${state.configuration.model} (${state.configuration.provider})`
    : 'Sin modelo conectado';
  const engineLabel = engine === 'local' ? 'Whisper local (small q8)' : 'Chrome (es-CO)';
  const responseTimeLabel =
    lastResponseMs !== null ? `${(lastResponseMs / 1000).toFixed(1)} s` : '—';

  const captionToShow =
    voice.revealedCaption ||
    voice.spokenCaption ||
    (activeStream
      ? truncateSpokenSummary(extractFirstParagraph(activeStream.text), jarvisSummaryMaxChars)
      : '');

  return (
    <section className="jarvis-shell" lang="es" aria-label="Interfaz de voz JARVIS">
      <header className="jarvis-topbar">
        <div className="jarvis-brand">
          <span className="jarvis-brand-emblem" aria-hidden="true">
            <JarvisCoreIcon size="md" aria-hidden="true" />
          </span>
          <h1>JARVIS</h1>
          <span className="jarvis-brand-sub">Asistente inteligente de voz · mismo Nod</span>
        </div>
        <div className="jarvis-top-actions">
          <button
            type="button"
            className="jarvis-top-btn"
            onClick={() => {
              voice.unlockAudio();
              setStatusNotice(null);
              voice.speakText('Hola, el sonido de JARVIS está funcionando correctamente.', {
                interrupt: true,
              });
            }}
          >
            <span>Probar sonido</span>
          </button>
          <button
            type="button"
            className="jarvis-top-btn"
            onClick={() => setVisualPaused((prev) => !prev)}
          >
            {visualPaused ? (
              <PlayIcon size="xs" aria-hidden="true" />
            ) : (
              <PauseIcon size="xs" aria-hidden="true" />
            )}
            <span>{visualPaused ? 'Reanudar animación' : 'Pausar animación'}</span>
          </button>
          <button
            type="button"
            className="jarvis-top-btn jarvis-top-btn-danger"
            onClick={() => void handleStartFresh()}
          >
            Empezar de cero
          </button>
        </div>
      </header>

      <div className="jarvis-stage">
        {/* Decorative energy connector beams from surrounding cards to central core */}
        <svg
          className="jarvis-beams"
          viewBox="0 0 1200 720"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path
            className="jarvis-beam-line"
            d="M 300 220 Q 440 280 560 320"
            data-active={runningActive || undefined}
          />
          <path
            className="jarvis-beam-pulse"
            d="M 300 220 Q 440 280 560 320"
            data-active={runningActive || undefined}
          />

          <path
            className="jarvis-beam-line"
            d="M 300 410 Q 440 370 560 340"
            data-waiting={waitingActive || undefined}
          />
          <path
            className="jarvis-beam-pulse"
            d="M 300 410 Q 440 370 560 340"
            data-waiting={waitingActive || undefined}
          />

          <path
            className="jarvis-beam-line"
            d="M 300 590 Q 450 470 560 375"
            data-active={scheduledActive || undefined}
          />
          <path
            className="jarvis-beam-pulse"
            d="M 300 590 Q 450 470 560 375"
            data-active={scheduledActive || undefined}
          />

          <path
            className="jarvis-beam-line"
            d="M 900 130 Q 760 220 640 305"
            data-active={usageActive || undefined}
          />
          <path
            className="jarvis-beam-pulse"
            d="M 900 130 Q 760 220 640 305"
            data-active={usageActive || undefined}
          />

          <path
            className="jarvis-beam-line"
            d="M 900 290 Q 760 315 640 330"
            data-active={appsActive || undefined}
          />
          <path
            className="jarvis-beam-pulse"
            d="M 900 290 Q 760 315 640 330"
            data-active={appsActive || undefined}
          />

          <path
            className="jarvis-beam-line"
            d="M 900 510 Q 760 440 640 365"
            data-active={convoActive || undefined}
          />
          <path
            className="jarvis-beam-pulse"
            d="M 900 510 Q 760 440 640 365"
            data-active={convoActive || undefined}
          />
        </svg>

        {/* Left column */}
        <div className="jarvis-col jarvis-col-left">
          <ClockCard />
          <RunningCard tasks={tasks} activity={activity} />
          <WaitingCard
            approvals={pendingApprovals}
            questions={pendingQuestions}
            payments={pendingPayments}
            browserHandoffTurnId={activeBrowserHandoffTurnId}
            busyApprovalId={busyApprovalId}
            onApprove={(item, approved) => void handleApprove(item, approved)}
            onOpenPayment={(id) => setFullscreenView({ kind: 'payment', id })}
            onOpenBrowser={(turnId) => setFullscreenView({ kind: 'browser', turnId })}
          />
          <ScheduledCard schedules={schedules} />
        </div>

        {/* Center column: WebGL Core + synced spoken text + voice & text controls */}
        <div className="jarvis-col-center">
          <JarvisCore
            state={coreState}
            audioLevelRef={voice.audioLevelRef}
            silenceProgress={voice.silenceProgress}
            silenceHeld={voice.silenceHeld}
            visualPaused={visualPaused}
            onTapCore={() => {
              voice.unlockAudio();
              if (voice.speaking) voice.stopSpeaking();
            }}
            onDropFiles={(files) => void handleUploadFiles(files)}
          />

          <div className="jarvis-caption-box" role="status" aria-live="polite">
            {captionToShow ? (
              <span>{captionToShow}</span>
            ) : (
              <span className="jarvis-caption-empty">
                Abre el micrófono o escribe abajo para hablar con JARVIS.
              </span>
            )}
          </div>

          {voiceOutput === 'server' && speechData && !speechData.synthesis && (
            <div className="jarvis-notice-banner" role="status">
              <span>
                No hay voz configurada: las respuestas quedarán escritas hasta que descargues Alex ·
                Spanish en Ajustes → Voz y audio.
              </span>
              <Button type="button" size="sm" variant="secondary" onClick={onOpenVoiceSettings}>
                Configurar voz
              </Button>
            </div>
          )}

          {(statusNotice || voice.voiceError) && (
            <div
              className="jarvis-notice-banner"
              data-kind={voice.voiceError || statusNotice?.kind === 'error' ? 'error' : 'info'}
              role="alert"
            >
              <span>{voice.voiceError || statusNotice?.text}</span>
              <button
                type="button"
                className="jarvis-link-btn"
                onClick={() => setStatusNotice(null)}
              >
                Cerrar
              </button>
            </div>
          )}

          <div className="jarvis-controls">
            <div className="jarvis-action-row">
              <button
                type="button"
                className="jarvis-mic-btn"
                data-open={voice.micOpen || undefined}
                disabled={!isActiveWindow}
                onClick={() => {
                  if (voice.micOpen) voice.closeMicrophone('user');
                  else void voice.openMicrophone();
                }}
              >
                <MicrophoneIcon size="sm" aria-hidden="true" />
                <span>{voice.micOpen ? 'Cerrar micrófono' : 'Abrir micrófono'}</span>
              </button>

              <Button
                type="button"
                variant="secondary"
                disabled={!voice.speaking}
                onClick={voice.stopSpeaking}
              >
                <StopIcon size="xs" aria-hidden="true" />
                Callar
              </Button>

              <Button
                type="button"
                variant="secondary"
                disabled={sending || (!draft.trim() && !attachments.length)}
                onClick={() => {
                  voice.unlockAudio();
                  voice.resetVoiceDraftState();
                  void handleSendMessage(draft);
                }}
              >
                <PaperPlaneTiltIcon size="xs" aria-hidden="true" />
                Enviar ya
              </Button>
            </div>

            <div className="jarvis-composer">
              {attachments.length > 0 && (
                <div className="jarvis-attachments">
                  {attachments.map((file) => (
                    <span key={file.id} className="jarvis-attachment-pill">
                      <span>{file.name}</span>
                      <button
                        type="button"
                        aria-label={`Quitar ${file.name}`}
                        onClick={() =>
                          setAttachments((prev) => prev.filter((item) => item.id !== file.id))
                        }
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="jarvis-composer-row">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    const files = event.target.files ? [...event.target.files] : [];
                    event.target.value = '';
                    void handleUploadFiles(files);
                  }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  square
                  disabled={uploading}
                  aria-label="Adjuntar archivos"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <PaperclipIcon size="sm" aria-hidden="true" />
                </Button>
                <textarea
                  className="jarvis-input"
                  rows={2}
                  aria-label="Mensaje para JARVIS"
                  placeholder={
                    dictationMode
                      ? 'Modo dictado activo: habla o escribe y pulsa Enviar ya…'
                      : 'Escribe, pega archivos o habla con JARVIS…'
                  }
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onPaste={handlePaste}
                  onKeyDown={handleKeyDown}
                />
              </div>

              <div className="jarvis-composer-meta">
                <div className="jarvis-meta-controls">
                  <label className="jarvis-inline-toggle">
                    <input
                      type="checkbox"
                      checked={dictationMode}
                      onChange={(event) => {
                        setDictationMode(event.target.checked);
                        writeJarvisDictationMode(event.target.checked);
                      }}
                    />
                    <span>Modo dictado</span>
                  </label>

                  <label className="jarvis-inline-toggle">
                    <span>Silencio:</span>
                    <select
                      className="jarvis-silence-select"
                      aria-label="Segundos de silencio antes de enviar"
                      value={silenceSeconds}
                      onChange={(event) => {
                        const next = writeJarvisSilenceSeconds(Number(event.target.value));
                        setSilenceSeconds(next);
                      }}
                    >
                      {Array.from(
                        { length: jarvisMaxSilenceSeconds - jarvisMinSilenceSeconds + 1 },
                        (_, idx) => jarvisMinSilenceSeconds + idx,
                      ).map((sec) => (
                        <option key={sec} value={sec}>
                          {sec} s
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="jarvis-inline-toggle">
                    <span>Motor:</span>
                    <select
                      className="jarvis-silence-select"
                      aria-label="Motor de escucha"
                      value={engine}
                      onChange={(event) => {
                        const next = event.target.value === 'local' ? 'local' : 'chrome';
                        setEngine(next);
                        writeJarvisSpeechEngine(next);
                      }}
                    >
                      <option value="chrome">Chrome (es-CO)</option>
                      <option value="local">On this computer (Whisper small)</option>
                    </select>
                  </label>

                  <label className="jarvis-inline-toggle">
                    <span>Voz:</span>
                    <select
                      className="jarvis-silence-select"
                      aria-label="Motor de voz de respuesta"
                      value={voiceOutput}
                      onChange={(event) => {
                        const next = event.target.value === 'server' ? 'server' : 'browser';
                        setVoiceOutput(next);
                        writeJarvisVoiceOutput(next);
                      }}
                    >
                      <option value="browser">Instantánea (español)</option>
                      <option value="server">Alex local (CPU)</option>
                    </select>
                  </label>
                </div>
                {uploading && <span>Subiendo archivo…</span>}
              </div>
            </div>
          </div>
        </div>

        {/* Right column */}
        <div className="jarvis-col jarvis-col-right">
          <UsageTodayCard usage={usageToday ?? undefined} />
          <AppsCard connections={connections} onOpenApps={() => onNavigate('/apps')} />
          <ConversationCard messages={messages} streamingText={activeStream?.text ?? ''} />
        </div>
      </div>

      {/* Bottom telemetry bar */}
      <footer className="jarvis-telemetry" aria-label="Estado del sistema JARVIS">
        <span className="jarvis-telemetry-item">
          Modelo: <strong>{modelLabel}</strong>
        </span>
        <span className="jarvis-telemetry-item">
          Voz: <strong>{voiceLabel}</strong>
        </span>
        <span className="jarvis-telemetry-item">
          Escucha: <strong>{engineLabel}</strong>
        </span>
        <span className="jarvis-telemetry-item">
          Última respuesta: <strong>{responseTimeLabel}</strong>
        </span>
      </footer>

      {/* Fullscreen in-JARVIS overlay for Browser Handoff or Vault Payment */}
      {fullscreenView && (
        <div
          className="jarvis-fullscreen-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Vista activa de JARVIS"
        >
          <div className="jarvis-fullscreen-main">
            <Suspense fallback={<p className="jarvis-empty">Abriendo vista…</p>}>
              {fullscreenView.kind === 'browser' ? (
                <BrowserHandoff turnId={fullscreenView.turnId} />
              ) : (
                <Payment id={fullscreenView.id} embedded onClose={() => setFullscreenView(null)} />
              )}
            </Suspense>
          </div>
          <aside className="jarvis-fullscreen-rail" aria-label="Controles de voz de JARVIS">
            <h2>{fullscreenView.kind === 'payment' ? 'Pago del Baúl' : 'Navegador de Nod'}</h2>
            <p>
              {fullscreenView.kind === 'payment'
                ? 'Ingresa el código de seguridad directamente en el formulario. Nunca se pide por voz.'
                : 'Completa el paso en el navegador de Nod y luego vuelve a JARVIS.'}
            </p>
            <button
              type="button"
              className="jarvis-mic-btn"
              data-open={voice.micOpen || undefined}
              onClick={() => {
                if (voice.micOpen) voice.closeMicrophone('user');
                else void voice.openMicrophone();
              }}
            >
              <MicrophoneIcon size="sm" aria-hidden="true" />
              <span>{voice.micOpen ? 'Cerrar micrófono' : 'Abrir micrófono'}</span>
            </button>
            <Button
              type="button"
              variant="secondary"
              disabled={!voice.speaking}
              onClick={voice.stopSpeaking}
            >
              <StopIcon size="xs" aria-hidden="true" />
              Callar
            </Button>
            <Button type="button" variant="secondary" onClick={() => setFullscreenView(null)}>
              Volver a JARVIS
            </Button>
          </aside>
        </div>
      )}

      {/* Server-authoritative single-window takeover overlay */}
      {!isActiveWindow && (
        <div
          className="jarvis-inactive-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="JARVIS activo en otra ventana"
        >
          <div className="jarvis-inactive-card">
            <h2>JARVIS está abierto en otra ventana</h2>
            <p>
              El micrófono y la voz se silenciaron aquí para evitar que hablen dos ventanas a la
              vez.
            </p>
            <Button type="button" disabled={claiming} onClick={() => void takeOver()}>
              {claiming ? 'Activando…' : 'Usar JARVIS aquí'}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

export default JarvisPage;
