import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  jarvisDefaultLocalVoice,
  languageCodeForVoice,
  type JarvisUsageToday,
  type JarvisWindowState,
} from '../shared/jarvis.ts';
import type { LocalSpeechControls } from '../ports/speech.ts';
import type { SpeechService } from './speech.ts';
import type { createPreferencesStore } from './preferences.ts';
import { ownerTimeZoneSql } from './preferences.ts';
import { events } from './events.ts';

const windowIdSchema = z
  .string()
  .trim()
  .min(8)
  .max(120)
  .regex(/^[A-Za-z0-9_-]+$/);

const windowLeaseMs = 15_000;

export function createJarvisWindowCoordinator(ownerId: string, leaseMs = windowLeaseMs) {
  let activeWindowId: string | null = null;
  let expiresAt = 0;

  function prune(now = Date.now()) {
    if (activeWindowId && now >= expiresAt) {
      activeWindowId = null;
      expiresAt = 0;
    }
  }

  function broadcast() {
    events.emit('event', {
      type: 'jarvis_window',
      ownerId,
      activeWindowId,
    });
  }

  function status(now = Date.now()): JarvisWindowState {
    prune(now);
    return {
      active: activeWindowId !== null,
      activeWindowId,
    };
  }

  function claim(windowId: string, now = Date.now()): JarvisWindowState {
    prune(now);
    const changed = activeWindowId !== windowId;
    activeWindowId = windowId;
    expiresAt = now + leaseMs;
    if (changed) broadcast();
    return { active: true, activeWindowId };
  }

  function heartbeat(windowId: string, now = Date.now()): JarvisWindowState {
    prune(now);
    if (!activeWindowId) {
      activeWindowId = windowId;
      expiresAt = now + leaseMs;
      broadcast();
      return { active: true, activeWindowId };
    }
    if (activeWindowId === windowId) {
      expiresAt = now + leaseMs;
      return { active: true, activeWindowId };
    }
    return { active: false, activeWindowId };
  }

  function release(windowId: string, now = Date.now()): JarvisWindowState {
    prune(now);
    if (activeWindowId === windowId) {
      activeWindowId = null;
      expiresAt = 0;
      broadcast();
    }
    return { active: activeWindowId !== null, activeWindowId };
  }

  return { status, claim, heartbeat, release };
}

export function registerJarvisRoutes(
  app: FastifyInstance,
  options: {
    pool: Pool;
    ownerId: string;
    speech: SpeechService;
    preferences: ReturnType<typeof createPreferencesStore>;
    localSpeech?: LocalSpeechControls;
  },
) {
  const { pool, ownerId, speech, preferences, localSpeech } = options;
  const coordinator = createJarvisWindowCoordinator(ownerId);
  const speakControllers = new Set<AbortController>();
  const transcribeControllers = new Set<AbortController>();

  app.get('/api/jarvis/launcher-status', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { active: coordinator.status().active };
  });

  app.get('/api/jarvis/window', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return coordinator.status();
  });

  app.post('/api/jarvis/window/claim', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { windowId } = z.object({ windowId: windowIdSchema }).strict().parse(request.body);
    return coordinator.claim(windowId);
  });

  app.post('/api/jarvis/window/heartbeat', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { windowId } = z.object({ windowId: windowIdSchema }).strict().parse(request.body);
    return coordinator.heartbeat(windowId);
  });

  app.post('/api/jarvis/window/release', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const raw =
      typeof request.body === 'string'
        ? (() => {
            try {
              return JSON.parse(request.body);
            } catch {
              return {};
            }
          })()
        : request.body;
    const { windowId } = z.object({ windowId: windowIdSchema }).strict().parse(raw);
    return coordinator.release(windowId);
  });

  app.get('/api/jarvis/usage-today', async (_request, reply): Promise<JarvisUsageToday> => {
    reply.header('Cache-Control', 'no-store');
    const zone = ownerTimeZoneSql;
    const dayStart = `(date_trunc('day', now() AT TIME ZONE ${zone}) AT TIME ZONE ${zone})`;
    const { rows } = await pool.query<{
      spent: number;
      plan: number;
      runs: number;
      input_tokens: number;
      output_tokens: number;
      unpriced: boolean;
      date: string;
      zone: string;
    }>(
      `SELECT
         COALESCE(sum(cost_usd), 0)::float8 AS spent,
         COALESCE(sum((details->>'estimateUsd')::float8) FILTER (WHERE cost_usd IS NULL AND (details->>'estimateUsd')::float8 > 0), 0)::float8 AS plan,
         count(DISTINCT COALESCE(turn_id::text, id::text))::int AS runs,
         COALESCE(sum(COALESCE((details->>'inputTokens')::bigint, 0) + COALESCE((details->>'cacheReadTokens')::bigint, 0) + COALESCE((details->>'cacheWriteTokens')::bigint, 0)), 0)::float8 AS input_tokens,
         COALESCE(sum(COALESCE((details->>'outputTokens')::bigint, 0)), 0)::float8 AS output_tokens,
         COALESCE(bool_or(details->>'status' = 'succeeded' AND COALESCE(cost_usd, (details->>'estimateUsd')::float8, 0) = 0), false) AS unpriced,
         to_char(now() AT TIME ZONE ${zone}, 'YYYY-MM-DD') AS date,
         ${zone} AS zone
       FROM model_usage
       WHERE owner_id = $1 AND created_at >= ${dayStart}`,
      [ownerId],
    );
    const row = rows[0];
    const spentUsd = row?.spent ?? 0;
    const planUsd = row?.plan ?? 0;
    return {
      spentUsd,
      planUsd,
      runs: row?.runs ?? 0,
      inputTokens: Math.round(row?.input_tokens ?? 0),
      outputTokens: Math.round(row?.output_tokens ?? 0),
      unpriced: Boolean(row?.unpriced),
      usingPlan: spentUsd === 0 && planUsd > 0,
      date: row?.date ?? new Date().toISOString().slice(0, 10),
      timeZone: row?.zone ?? 'UTC',
    };
  });

  app.post('/api/jarvis/speak', async (request, reply) => {
    const { text, voice } = z
      .object({
        text: z.string().trim().min(1).max(600),
        voice: z.string().max(128).nullable().optional(),
      })
      .strict()
      .parse(request.body);
    if (!speech.configured) {
      return reply.code(409).send({
        error: 'No hay ninguna voz configurada en Ajustes → Voz y audio.',
        code: 'speech_not_configured',
      });
    }
    const saved = await preferences.get();
    const available = speech.voices;
    const requestedVoice = voice ?? saved.speechVoice;
    const chosen =
      (requestedVoice && available.find((item) => item.id === requestedVoice)?.id) ??
      available.find((item) => item.id === jarvisDefaultLocalVoice)?.id ??
      speech.defaultVoice;
    const controller = new AbortController();
    speakControllers.add(controller);
    const stop = () => controller.abort();
    reply.raw.once('close', stop);
    try {
      const audio = await speech.synthesize(
        text,
        AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        chosen ? { voice: chosen } : undefined,
      );
      return reply.header('Cache-Control', 'no-store').type(audio.mimeType).send(audio.bytes);
    } finally {
      speakControllers.delete(controller);
      reply.raw.off('close', stop);
    }
  });

  app.post('/api/jarvis/transcribe', async (request, reply) => {
    const controller = new AbortController();
    transcribeControllers.add(controller);
    const stop = () => controller.abort();
    reply.raw.once('close', stop);
    try {
      let recording: { bytes: Buffer; mimeType: string; name: string } | undefined;
      let language: string | undefined;
      for await (const part of request.parts({
        limits: {
          fileSize: 25 * 1024 * 1024,
          files: 1,
          fields: 2,
          parts: 3,
          fieldSize: 1024,
        },
      })) {
        controller.signal.throwIfAborted();
        if (part.type === 'file') {
          if (part.fieldname !== 'file' || !part.mimetype.startsWith('audio/')) {
            return reply.code(400).send({ error: 'Envía un archivo de audio válido.' });
          }
          const bytes = await part.toBuffer();
          if (part.file.truncated || !bytes.length) {
            return reply
              .code(400)
              .send({ error: 'La grabación de audio está vacía o es muy grande.' });
          }
          recording = { bytes, mimeType: part.mimetype, name: part.filename || 'jarvis.wav' };
        } else if (part.fieldname === 'language' && typeof part.value === 'string') {
          language = part.value.trim().slice(0, 35) || undefined;
        }
      }
      if (!recording) return reply.code(400).send({ error: 'No se recibió audio.' });
      const saved = await preferences.get();
      const forcedLanguage = language ?? languageCodeForVoice(saved.speechVoice);
      if (
        !speech.transcriptionConfigured &&
        localSpeech &&
        localSpeech.transcriptionStatus().state !== 'ready'
      ) {
        return reply.code(409).send({
          error: 'Descarga las voces gratis en Ajustes → Voz y audio para usar Whisper local.',
          code: 'speech_not_configured',
        });
      }
      const text = await speech.transcribe(
        { ...recording, language: forcedLanguage },
        AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      );
      return { text, language: forcedLanguage };
    } finally {
      transcribeControllers.delete(controller);
      reply.raw.off('close', stop);
    }
  });

  app.addHook('preClose', async () => {
    for (const controller of speakControllers) controller.abort();
    for (const controller of transcribeControllers) controller.abort();
  });

  return coordinator;
}
