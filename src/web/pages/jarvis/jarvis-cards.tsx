import { useEffect, useRef, useState } from 'react';
import type {
  Activity,
  Connection,
  Message,
  Schedule,
  Task,
  VerificationRequest,
} from '../../../shared/contracts';
import type { JarvisUsageToday } from '../../../shared/jarvis';
import { plainText } from '../../../shared/plain-text';
import { ownedArtifactUrl } from '../../lib/attachment-url';
import { Button } from '../../ui/button';

export type JarvisCardId =
  'clock' | 'running' | 'waiting' | 'scheduled' | 'usage' | 'apps' | 'conversation';

function useSweepOnChange(signature: string) {
  const previous = useRef(signature);
  const [sweeping, setSweeping] = useState(false);
  useEffect(() => {
    if (previous.current === signature) return;
    previous.current = signature;
    if (!signature || signature === '0') return;
    setSweeping(true);
    const timer = window.setTimeout(() => setSweeping(false), 900);
    return () => window.clearTimeout(timer);
  }, [signature]);
  return sweeping;
}

function formatUsd(value: number) {
  if (value <= 0) return '$0.00';
  if (value < 0.01) return '<$0.01';
  return `$${value.toFixed(2)}`;
}

function formatTokens(count: number) {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

export function ClockCard() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(new Date());
    };
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  const time = new Intl.DateTimeFormat('es-CO', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);
  const date = new Intl.DateTimeFormat('es-CO', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);

  return (
    <article className="jarvis-card jarvis-card-clock" data-card-id="clock">
      <header className="jarvis-card-head">
        <h2>Hora y fecha</h2>
      </header>
      <div className="jarvis-clock-time">{time}</div>
      <div className="jarvis-clock-date">{date}</div>
    </article>
  );
}

export function RunningCard({ tasks, activity }: { tasks: Task[]; activity: Activity[] }) {
  const activeTasks = tasks.filter((task) => task.status === 'working' || task.status === 'queued');
  const activeItems = activity.filter((item) => !item.botId);
  const hasActivity = activeTasks.length > 0 || activeItems.length > 0;
  const sig = `${activeTasks.map((t) => `${t.id}:${t.now}`).join('|')}|${activeItems.map((a) => `${a.turnId}:${a.step}`).join('|')}`;
  const sweeping = useSweepOnChange(sig);

  return (
    <article
      className="jarvis-card"
      data-card-id="running"
      data-active={hasActivity || undefined}
      data-sweep={sweeping || undefined}
    >
      <header className="jarvis-card-head">
        <h2>En curso</h2>
        {hasActivity && (
          <span className="jarvis-pill">{activeTasks.length || activeItems.length}</span>
        )}
      </header>
      {hasActivity ? (
        <ul className="jarvis-list">
          {activeTasks.slice(0, 3).map((task) => (
            <li key={task.id} className="jarvis-list-item">
              <strong className="jarvis-item-title">{task.title}</strong>
              {task.now && <span className="jarvis-item-sub">{task.now}</span>}
            </li>
          ))}
          {!activeTasks.length &&
            activeItems.slice(0, 3).map((item) => (
              <li key={item.turnId} className="jarvis-list-item">
                <strong className="jarvis-item-title">{item.title || 'Trabajando…'}</strong>
                <span className="jarvis-item-sub">
                  {item.step || (item.doing === 'tool' ? 'Ejecutando herramienta' : 'Pensando…')}
                </span>
              </li>
            ))}
        </ul>
      ) : (
        <p className="jarvis-empty">Sin tareas en curso</p>
      )}
    </article>
  );
}

export interface PendingApprovalItem {
  messageId: string;
  approvalId: string;
  title: string;
  app: string;
  body?: string;
}

export interface PendingQuestionItem {
  messageId: string;
  text: string;
}

export interface PendingPaymentItem {
  id: string;
  label: string;
}

export function WaitingCard({
  approvals,
  questions,
  payments,
  browserHandoffTurnId,
  busyApprovalId,
  onApprove,
  onOpenPayment,
  onOpenBrowser,
}: {
  approvals: PendingApprovalItem[];
  questions: PendingQuestionItem[];
  payments: PendingPaymentItem[];
  browserHandoffTurnId: string | null;
  busyApprovalId: string | null;
  onApprove(item: PendingApprovalItem, approved: boolean): void;
  onOpenPayment(paymentId: string): void;
  onOpenBrowser(turnId: string): void;
}) {
  const total =
    approvals.length + questions.length + payments.length + (browserHandoffTurnId ? 1 : 0);
  const sig = `${approvals.map((a) => a.approvalId).join(',')}|${questions.map((q) => q.messageId).join(',')}|${payments.map((p) => p.id).join(',')}|${browserHandoffTurnId ?? ''}`;
  const sweeping = useSweepOnChange(sig);

  return (
    <article
      className="jarvis-card jarvis-card-waiting"
      data-card-id="waiting"
      data-waiting={total > 0 || undefined}
      data-sweep={sweeping || undefined}
    >
      <header className="jarvis-card-head">
        <h2>Esperando por ti</h2>
        {total > 0 && <span className="jarvis-pill jarvis-pill-orange">{total}</span>}
      </header>
      {total === 0 ? (
        <p className="jarvis-empty">Nada esperando por ti</p>
      ) : (
        <div className="jarvis-waiting-groups">
          {approvals.length > 0 && (
            <div className="jarvis-waiting-section">
              <h3>Aprobaciones</h3>
              <ul className="jarvis-list">
                {approvals.slice(0, 2).map((item) => (
                  <li key={item.approvalId} className="jarvis-list-item jarvis-waiting-item">
                    <strong className="jarvis-item-title">{item.title}</strong>
                    {item.app && <span className="jarvis-item-sub">{item.app}</span>}
                    <div className="jarvis-inline-actions">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busyApprovalId === item.approvalId}
                        onClick={() => onApprove(item, true)}
                      >
                        Aprobar
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={busyApprovalId === item.approvalId}
                        onClick={() => onApprove(item, false)}
                      >
                        Rechazar
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {questions.length > 0 && (
            <div className="jarvis-waiting-section">
              <h3>Preguntas</h3>
              <ul className="jarvis-list">
                {questions.slice(0, 2).map((q) => (
                  <li key={q.messageId} className="jarvis-list-item">
                    <strong className="jarvis-item-title">{plainText(q.text).slice(0, 110)}</strong>
                    <span className="jarvis-item-sub">Habla o escribe para responder</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(payments.length > 0 || browserHandoffTurnId) && (
            <div className="jarvis-waiting-section">
              <h3>Pagos y navegador</h3>
              <div className="jarvis-inline-actions">
                {payments.map((payment) => (
                  <Button
                    key={payment.id}
                    type="button"
                    size="sm"
                    onClick={() => onOpenPayment(payment.id)}
                  >
                    Revisar pago
                  </Button>
                ))}
                {browserHandoffTurnId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => onOpenBrowser(browserHandoffTurnId)}
                  >
                    Abrir navegador
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export function ScheduledCard({ schedules }: { schedules: Schedule[] }) {
  const active = schedules.filter((item) => item.enabled);
  const sig = active.map((s) => `${s.id}:${s.nextRun ?? ''}`).join('|');
  const sweeping = useSweepOnChange(sig);

  return (
    <article
      className="jarvis-card"
      data-card-id="scheduled"
      data-active={active.length > 0 || undefined}
      data-sweep={sweeping || undefined}
    >
      <header className="jarvis-card-head">
        <h2>Programadas</h2>
        {active.length > 0 && <span className="jarvis-pill">{active.length}</span>}
      </header>
      {active.length > 0 ? (
        <ul className="jarvis-list">
          {active.slice(0, 3).map((item) => (
            <li key={item.id} className="jarvis-list-item">
              <strong className="jarvis-item-title">{item.title}</strong>
              <span className="jarvis-item-sub">
                {item.nextRun
                  ? new Intl.DateTimeFormat('es-CO', {
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: false,
                    }).format(new Date(item.nextRun))
                  : item.kind === 'recurring'
                    ? 'Recurrente'
                    : 'Programada'}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="jarvis-empty">Sin tareas programadas</p>
      )}
    </article>
  );
}

export function UsageTodayCard({ usage }: { usage?: JarvisUsageToday }) {
  const hasUsage = Boolean(usage && (usage.runs > 0 || usage.spentUsd > 0 || usage.planUsd > 0));
  const sig = usage ? `${usage.runs}:${usage.spentUsd}:${usage.planUsd}` : '0';
  const sweeping = useSweepOnChange(sig);

  return (
    <article
      className="jarvis-card"
      data-card-id="usage"
      data-active={hasUsage || undefined}
      data-sweep={sweeping || undefined}
    >
      <header className="jarvis-card-head">
        <h2>Uso de hoy</h2>
        {hasUsage && usage && <span className="jarvis-pill">{usage.runs}</span>}
      </header>
      {hasUsage && usage ? (
        <div className="jarvis-usage-body">
          {usage.usingPlan ? (
            <>
              <div className="jarvis-usage-figure">~{formatUsd(usage.planUsd)}</div>
              <p className="jarvis-usage-note">
                Costo real $0.00 · equivalente a precios de API (cubierto por tu plan)
              </p>
            </>
          ) : (
            <>
              <div className="jarvis-usage-figure">{formatUsd(usage.spentUsd)}</div>
              {usage.planUsd > 0 && (
                <p className="jarvis-usage-note">
                  + ~{formatUsd(usage.planUsd)} a precios de API en tu plan
                </p>
              )}
            </>
          )}
          <div className="jarvis-usage-meta">
            <span>
              {usage.runs} {usage.runs === 1 ? 'ejecución' : 'ejecuciones'}
            </span>
            {(usage.inputTokens > 0 || usage.outputTokens > 0) && (
              <span>
                {formatTokens(usage.inputTokens)} in · {formatTokens(usage.outputTokens)} out
              </span>
            )}
          </div>
        </div>
      ) : (
        <p className="jarvis-empty">Sin uso registrado hoy</p>
      )}
    </article>
  );
}

export function AppsCard({
  connections,
  onOpenApps,
}: {
  connections: Connection[];
  onOpenApps(): void;
}) {
  const connected = connections.filter((c) => c.status === 'connected');
  const sig = connected.map((c) => c.slug).join(',');
  const sweeping = useSweepOnChange(sig);

  return (
    <article
      className="jarvis-card"
      data-card-id="apps"
      data-active={connected.length > 0 || undefined}
      data-sweep={sweeping || undefined}
    >
      <header className="jarvis-card-head">
        <h2>Apps conectadas</h2>
        {connected.length > 0 && <span className="jarvis-pill">{connected.length}</span>}
      </header>
      {connected.length > 0 ? (
        <ul className="jarvis-chip-list">
          {connected.slice(0, 6).map((app) => (
            <li key={app.connectionId ?? app.slug} className="jarvis-app-chip">
              <span className="jarvis-app-dot" aria-hidden="true" />
              <span>{app.name}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="jarvis-empty-row">
          <p className="jarvis-empty">Sin apps conectadas</p>
          <button type="button" className="jarvis-link-btn" onClick={onOpenApps}>
            Conectar apps
          </button>
        </div>
      )}
    </article>
  );
}

function readableConversationText(source: string): string {
  return source
    .replace(/\r\n?/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function ConversationCard({
  messages,
  streamingText,
}: {
  messages: Message[];
  streamingText: string;
}) {
  const visible = messages.filter((m) => m.text.trim() || m.attachments.length > 0).slice(-6);
  const lastId = visible.at(-1)?.id ?? '';
  const sig = `${lastId}:${streamingText.length > 0 ? 'stream' : 'done'}`;
  const sweeping = useSweepOnChange(sig);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible.length, lastId, streamingText]);

  const hasContent = visible.length > 0 || Boolean(streamingText);

  return (
    <article
      className="jarvis-card jarvis-card-conversation"
      data-card-id="conversation"
      data-active={hasContent || undefined}
      data-sweep={sweeping || undefined}
    >
      <header className="jarvis-card-head">
        <h2>Conversación</h2>
      </header>
      {hasContent ? (
        <div ref={scrollerRef} className="jarvis-convo-scroll">
          {visible.map((msg) => {
            const audioFiles = msg.attachments.filter((a) => a.mimeType.startsWith('audio/'));
            const text = readableConversationText(msg.displayText ?? msg.text);
            return (
              <div key={msg.id} className="jarvis-convo-entry" data-role={msg.role}>
                <span className="jarvis-convo-label">
                  {msg.role === 'user' ? 'SOLICITUD' : 'JARVIS'}
                </span>
                {audioFiles
                  .filter((clip) => ownedArtifactUrl(clip.url))
                  .map((clip) => (
                    <audio
                      key={clip.id}
                      className="jarvis-convo-audio"
                      controls
                      preload="none"
                      src={clip.url}
                    />
                  ))}
                {text && <p className="jarvis-convo-text">{text}</p>}
              </div>
            );
          })}
          {streamingText && (
            <div className="jarvis-convo-entry" data-role="assistant">
              <span className="jarvis-convo-label">JARVIS</span>
              <p className="jarvis-convo-text">{readableConversationText(streamingText)}</p>
            </div>
          )}
        </div>
      ) : (
        <p className="jarvis-empty">Sin conversación aún</p>
      )}
    </article>
  );
}

export function extractPendingPayments(
  messages: Message[],
  verifications: VerificationRequest[],
): PendingPaymentItem[] {
  const byId = new Map<string, PendingPaymentItem>();
  const paymentRegex = /\/payments\/([a-f0-9-]{36})/gi;
  for (const message of messages.slice(-12)) {
    if (message.role !== 'assistant') continue;
    let match: RegExpExecArray | null;
    while ((match = paymentRegex.exec(message.text)) !== null) {
      const id = match[1]!;
      byId.set(id, { id, label: 'Pago pendiente del Baúl' });
    }
  }
  for (const verification of verifications) {
    if (verification.kind === 'payment' && !byId.has(verification.id)) {
      byId.set(verification.id, { id: verification.id, label: 'Verificación de pago' });
    }
  }
  return [...byId.values()];
}
