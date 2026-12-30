import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  dedupeTranscriptWords,
  extractFirstParagraph,
  extractFirstReadySentence,
  isIncompleteSpanishUtterance,
  isJarvisChannel,
  isPaymentVoiceConfirmation,
  isWebChannel,
  jarvisSummaryMaxChars,
  languageCodeForVoice,
  parseVoiceCommands,
  truncateSpokenSummary,
} from '../src/shared/jarvis.ts';
import { createJarvisWindowCoordinator } from '../src/server/jarvis.ts';
import { events, type ServerEvent } from '../src/server/events.ts';
import { localSpeechModels } from '../src/providers/local-speech/models.ts';
import { firstInstruction } from '../src/runtime/prompt.ts';
import { sidebarItems } from '../src/web/lib/navigation.ts';
import { jarvisCorePath } from '../src/web/ui/nod-icons.ts';

describe('JARVIS shared helpers', () => {
  it('extracts first paragraph stripped of markdown and caps spoken summaries at 300 chars', () => {
    const markdown =
      'Hola, **revisé** tu [correo](https://example.com) y encontré 2 facturas.\n\nDetalle técnico con ```codigo``` y lista:\n- Factura 1\n- Factura 2';
    const first = extractFirstParagraph(markdown);
    assert.equal(first, 'Hola, revisé tu correo y encontré 2 facturas.');

    const longText =
      'Esta es una respuesta larga en español que intenta explicar muchos detalles técnicos sobre tu calendario, tus correos pendientes, los documentos compartidos y varias tareas programadas. '.repeat(
        3,
      );
    const summary = truncateSpokenSummary(longText);
    assert.ok(summary.length <= jarvisSummaryMaxChars);
    assert.ok(summary.endsWith('.'));
  });

  it('extracts the first ready sentence for low-latency streaming playback', () => {
    assert.equal(extractFirstReadySentence('Hola'), null);
    assert.equal(
      extractFirstReadySentence('Ya revisé tu agenda de hoy. Tienes tres reuniones por la tarde.'),
      'Ya revisé tu agenda de hoy.',
    );
  });

  it('deduplicates repeated consecutive words and two-word dictation stutters', () => {
    assert.equal(dedupeTranscriptWords('hola hola hola mundo'), 'hola mundo');
    assert.equal(
      dedupeTranscriptWords('Envía envía el correo por favor por favor'),
      'Envía el correo por favor',
    );
  });

  it('parses voice commands espera, un momento, and envíalo without keeping them in the message', () => {
    assert.deepEqual(parseVoiceCommands('Busca el vuelo a Bogotá espera'), {
      action: 'hold',
      cleaned: 'Busca el vuelo a Bogotá',
    });
    assert.deepEqual(parseVoiceCommands('Agrega a Ana un momento'), {
      action: 'hold',
      cleaned: 'Agrega a Ana',
    });
    assert.deepEqual(parseVoiceCommands('Revisa mis correos de hoy envíalo'), {
      action: 'send',
      cleaned: 'Revisa mis correos de hoy',
    });
    assert.deepEqual(parseVoiceCommands('Resume las noticias de tecnología'), {
      action: null,
      cleaned: 'Resume las noticias de tecnología',
    });
  });

  it('detects incomplete Spanish utterances for extended silence grace', () => {
    assert.equal(isIncompleteSpanishUtterance('Mándale un correo a'), true);
    assert.equal(isIncompleteSpanishUtterance('Quiero revisar la factura de'), true);
    assert.equal(isIncompleteSpanishUtterance('Revisa mi correo de hoy.'), false);
    assert.equal(isIncompleteSpanishUtterance('Resume mis pendientes de hoy'), false);
  });

  it('blocks bare spoken payment confirmations while allowing normal questions', () => {
    assert.equal(isPaymentVoiceConfirmation('sí'), true);
    assert.equal(isPaymentVoiceConfirmation('Adelante'), true);
    assert.equal(isPaymentVoiceConfirmation('apruebo por favor'), true);
    assert.equal(isPaymentVoiceConfirmation('¿Cuánto es el total de la compra?'), false);
  });

  it('maps chosen voices to explicit Whisper language codes without guessing', () => {
    assert.equal(languageCodeForVoice('local:em_alex'), 'es');
    assert.equal(languageCodeForVoice('local:ef_dora'), 'es');
    assert.equal(languageCodeForVoice('local:pm_alex'), 'pt');
    assert.equal(languageCodeForVoice('local:af_heart'), 'en');
    assert.equal(languageCodeForVoice(null), 'es');
  });

  it('recognizes web and web:jarvis channels properly', () => {
    assert.equal(isWebChannel('web'), true);
    assert.equal(isWebChannel('web:jarvis'), true);
    assert.equal(isWebChannel('telegram'), false);
    assert.equal(isJarvisChannel('web:jarvis'), true);
    assert.equal(isJarvisChannel('web'), false);
  });
});

describe('JARVIS single-window coordinator', () => {
  it('enforces one active window, broadcasts changes, and expires stale leases', () => {
    const received: ServerEvent[] = [];
    const listener = (event: ServerEvent) => {
      if (event.type === 'jarvis_window') received.push(event);
    };
    events.on('event', listener);
    try {
      const coord = createJarvisWindowCoordinator('owner-test', 10_000);
      assert.deepEqual(coord.status(1000), { active: false, activeWindowId: null });

      assert.deepEqual(coord.claim('win_aaaa1111', 1000), {
        active: true,
        activeWindowId: 'win_aaaa1111',
      });
      assert.deepEqual(coord.heartbeat('win_bbbb2222', 2000), {
        active: false,
        activeWindowId: 'win_aaaa1111',
      });

      // Second window claims ownership
      assert.deepEqual(coord.claim('win_bbbb2222', 3000), {
        active: true,
        activeWindowId: 'win_bbbb2222',
      });
      assert.deepEqual(coord.heartbeat('win_aaaa1111', 4000), {
        active: false,
        activeWindowId: 'win_bbbb2222',
      });

      // Release clears active window
      assert.deepEqual(coord.release('win_bbbb2222', 5000), {
        active: false,
        activeWindowId: null,
      });

      // Lease expires cleanly after TTL
      coord.claim('win_cccc3333', 6000);
      assert.deepEqual(coord.status(20_000), { active: false, activeWindowId: null });
      assert.ok(received.length >= 3);
    } finally {
      events.off('event', listener);
    }
  });
});

describe('Local Whisper small q8 model configuration', () => {
  it('uses onnx-community/whisper-small quantized ONNX artifacts', () => {
    const whisper = localSpeechModels.find((m) => m.name === 'whisper');
    assert.ok(whisper);
    assert.equal(whisper.repository, 'onnx-community/whisper-small');
    assert.ok(whisper.files.some((f) => f.path === 'onnx/encoder_model_quantized.onnx'));
    assert.ok(whisper.files.some((f) => f.path === 'onnx/decoder_model_merged_quantized.onnx'));
  });
});

describe('JARVIS modular integration and isolation', () => {
  it('places JARVIS immediately after Vault as the last sidebar item with its own energy-core icon', () => {
    const vaultIdx = sidebarItems.findIndex((item) => item.path === '/vault');
    const jarvisIdx = sidebarItems.findIndex((item) => item.path === '/jarvis');
    assert.ok(vaultIdx >= 0);
    assert.equal(jarvisIdx, vaultIdx + 1);
    assert.equal(jarvisIdx, sidebarItems.length - 1);
    assert.equal(sidebarItems[jarvisIdx]?.label, 'JARVIS');
    assert.ok(jarvisCorePath.startsWith('M') && jarvisCorePath.length > 40);
  });

  it('injects JARVIS executive assistant persona only when context.jarvis is true', () => {
    const base = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      sessionId: 'session-1',
      prompt: 'Analiza las opciones del proyecto',
      history: [],
      attachments: [],
    } as unknown as Parameters<typeof firstInstruction>[0];

    const normalPrompt = firstInstruction({ ...base, channel: 'web' }, false, new Set());
    assert.equal(normalPrompt.includes('jarvisVoiceMode'), false);

    const jarvisPrompt = firstInstruction(
      { ...base, channel: 'web:jarvis', jarvis: true },
      false,
      new Set(),
    );
    assert.equal(jarvisPrompt.includes('jarvisVoiceMode'), true);
    assert.equal(jarvisPrompt.includes('asistente inteligente de alto nivel'), true);
  });
});
