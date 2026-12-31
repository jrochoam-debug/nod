# CAMBIOS-JARVIS.md

Registro completo de los cambios realizados en la rama `jarvis` sobre `n8n-io/nod`. Cada arreglo o ajuste posterior se anotará al final de este archivo.

---

## 1. Utilidades compartidas y canal JARVIS

- **`src/shared/jarvis.ts`** _(nuevo)_:
  - Tipos `JarvisCoreState`, `JarvisSpeechEngine`, `JarvisWindowState`, `JarvisUsageToday`.
  - Helpers de canal `isWebChannel` / `isJarvisChannel` (`web:jarvis`).
  - Extracción del primer párrafo (`extractFirstParagraph`), recorte limpio a 300 caracteres (`truncateSpokenSummary`), detección de primera frase lista durante streaming (`extractFirstReadySentence`).
  - Deduplicación de palabras repetidas consecutivas (`dedupeTranscriptWords`), comandos hablados «espera» / «un momento» / «envíalo» (`parseVoiceCommands`), detección de frases incompletas en español (`isIncompleteSpanishUtterance`), protección contra confirmaciones habladas durante pagos (`isPaymentVoiceConfirmation`) y resolución de idioma forzado por voz (`languageCodeForVoice`).
- **`src/shared/app-pages.json`**:
  - Registro de la ruta `/jarvis` como `"JARVIS"`.

## 2. Backend JARVIS, voz local y tiempos límite

- **`src/server/jarvis.ts`** _(nuevo)_:
  - Coordinador de ventana única en el servidor (`createJarvisWindowCoordinator`) con endpoints `/api/jarvis/window`, `/api/jarvis/window/claim`, `/api/jarvis/window/heartbeat`, `/api/jarvis/window/release` y verificación segura de estado para el lanzador (`/api/jarvis/launcher-status`).
  - Endpoint `/api/jarvis/usage-today` con uso real del día y cálculo equivalente a precios de API (`planUsd`, `usingPlan`) cuando el costo real es `$0` en planes como ChatGPT.
  - Endpoint `/api/jarvis/speak` para síntesis inmediata por frase (usando voz elegida o `local:em_alex` por defecto).
  - Endpoint `/api/jarvis/transcribe` para transcripción directa con Whisper local e idioma forzado.
- **`src/providers/local-speech/models.ts`**, **`src/providers/local-speech/index.ts`**, **`src/providers/local-speech/worker.ts`**, **`src/ports/speech.ts`**, **`src/server/speech.ts`**, **`src/server/speech-router.ts`**:
  - Actualización de Whisper local a **`onnx-community/whisper-small`** (`q8`) con hashes SHA-256 verificados.
  - Soporte de idioma forzado (`language`) derivado automáticamente de la voz seleccionada para no adivinar idioma.
- **`src/server/events.ts`**, **`src/server/app.ts`**, **`src/server/audio-messages.ts`**, **`src/server/access.ts`**:
  - Habilitación de la ruta `/jarvis` y del estado de lanzador en `access.ts`.
  - Propagación de `channel: 'web:jarvis'` en `/api/messages` y `/api/messages/audio`, streaming de deltas y difusión SSE de `jarvis_window`.
- **`src/ports/agent.ts`**, **`src/runtime/prompt.ts`**, **`src/server/thread.ts`**, **`src/server/composition.ts`**:
  - Instrucciones para responder siempre en español desde JARVIS con un primer párrafo resumen hablado de máximo 300 caracteres.
  - Reescritura automática del resumen hablado si supera 300 caracteres (`summarizeSpoken`) y adjunción del audio directamente al **mismo mensaje** del asistente (un solo mensaje con audio arriba y texto debajo).
  - Suma de mensajes dictados/enviados mientras Nod trabaja a la tarea en curso (`web` ↔ `web:jarvis`).
  - Registro de `registerJarvisRoutes` en `composition.ts`.
- **`src/server/memory-learning.ts`** y **`src/server/composition.ts`**:
  - Límite máximo de **15 segundos** al guardar notas de memoria (`memory_learn`), ejecutándose en segundo plano en turnos de JARVIS para no frenar la respuesta.
- **`src/server/trust.ts`**:
  - Límite máximo de **15 segundos** en la revisión de permisos (`trust.check`); si vence, la acción nunca se aprueba ni ejecuta automáticamente y queda pendiente de aprobación del usuario.
- **`src/server/integrations.ts`** y **`public/connected.html`**:
  - Redirección de OAuth desde chat/JARVIS a `/connected.html` con cierre automático de la pestaña al terminar sin abrir otra copia de Nod.

## 3. Interfaz de voz JARVIS (`/jarvis`) y ajustes

- **`src/web/lib/navigation.ts`**, **`src/web/components/bots.tsx`**, **`src/web/components/page-title.tsx`**, **`src/web/workspace.tsx`**, **`src/web/hooks/use-app-state.ts`**, **`src/web/lib/ui-preferences.ts`**:
  - Entrada «JARVIS» al final de la barra lateral principal (fuera de Settings) con ruta `/jarvis` y propagación del evento SSE `jarvis_window`.
- **`src/web/components/message/index.tsx`**:
  - En mensajes del asistente con audio y texto, el reproductor de audio se muestra arriba y el texto debajo en un solo mensaje; el chat normal sin audio no cambia.
- **`src/web/components/message/setup-link.tsx`**:
  - Escucha de `BroadcastChannel('nod.apps')` para reflejar de inmediato la conexión al cerrarse la pestaña OAuth.
- **`src/web/components/voice-settings.tsx`**:
  - Opción `On this computer` (Whisper small q8 local) junto a `Chrome (es-CO)` en **Settings → Voice & audio**.
- **`src/web/pages/jarvis/jarvis-core.tsx`** _(nuevo)_:
  - Núcleo de energía WebGL en GPU con 4 estados (en espera gris, escuchando azul suave, pensando ámbar, hablando azul que late con la voz), arranque animado corto, menor tasa de cuadros en reposo, pausa automática en pestaña oculta, control de pausa, respeto a `prefers-reduced-motion`, aro de cuenta regresiva de silencio y arrastre de archivos al núcleo.
- **`src/web/pages/jarvis/use-jarvis-voice.ts`** _(nuevo)_:
  - Reconocimiento en español (`es-CO`) en vivo con Chrome por defecto y respaldo/opción Whisper local (`On this computer`), deduplicación de resultados finales y palabras repetidas, autoenvío tras silencio configurable (2–10 s, extensión en frases incompletas), comandos «espera»/«un momento»/«envíalo», modo dictado, envío al cerrar micrófono solo si hubo voz, reproducción TTS desde la primera frase con texto sincronizado bajo el núcleo, pausa automática del micrófono al hablar y «Callar» sin detener la tarea.
- **`src/web/pages/jarvis/use-jarvis-window.ts`** _(nuevo)_:
  - Sincronización de ventana única contra el servidor; las ventanas secundarias silencian micrófono y voz y muestran «JARVIS está abierto en otra ventana» con botón «Usar JARVIS aquí».
- **`src/web/pages/jarvis/jarvis-cards.tsx`** _(nuevo)_:
  - Tarjetas con datos reales de Nod y estados vacíos en español: _Hora y fecha_, _En curso_, _Esperando por ti_ (aprobaciones inline, preguntas y pagos/navegador), _Programadas_, _Uso de hoy_ (con equivalente API en planes), _Apps conectadas_ y _Conversación_ (`SOLICITUD` / `JARVIS`).
- **`src/web/pages/jarvis/index.tsx`** y **`src/web/pages/jarvis/jarvis.css`** _(nuevos)_:
  - Pantalla completa sin scroll en 3 columnas responsivas (ventana angosta oculta tarjetas), líneas de energía hacia el núcleo con pulsos y barrido de luz, franja de estado (modelo, voz, motor de escucha y tiempo de la última respuesta), vista pantalla completa interna para Navegador y Pagos del Baúl con columna lateral de voz, bloqueo de confirmaciones habladas en pagos (nunca pide CVV por voz) y botón «Empezar de cero».

## 4. Automatización para Windows y pruebas

- **`scripts/windows/instalar-jarvis.ps1`** _(nuevo)_: valida carpeta segura (fuera de Escritorio/Documentos/OneDrive/Dropbox/iCloud), verifica Node.js 24.21+, Git, pnpm 10.34.5 (`corepack enable`), Docker Desktop con Compose v2 y Buildx (sin tocar memoria de Docker), genera `NOD_VAULT_KEY` en `.env`, guarda `.local/logs/nod-server.log` con `#access=` oculto, copia el enlace de acceso con `Set-Clipboard` y crea accesos directos.
- **`scripts/windows/iniciar-jarvis.ps1`** _(nuevo)_: abre Docker Desktop si está cerrado, arranca Nod en segundo plano, consulta al servidor si ya hay un JARVIS abierto para traer Chrome al frente o abre `http://localhost:4310/jarvis` en ventana de app de Chrome.
- **`scripts/windows/apagar-jarvis.ps1`** _(nuevo)_: detiene Nod y los contenedores Docker (`docker compose stop`) sin borrar datos.
- **`scripts/windows/crear-accesos-directos.ps1`** _(nuevo)_: crea los accesos directos «JARVIS» (`Ctrl + Alt + J`) y «Apagar JARVIS» en el Escritorio y Menú Inicio.
- **`tests/jarvis.test.ts`** _(nuevo)_: pruebas unitarias de helpers de voz/resumen, coordinador de ventana única y manifiesto `whisper-small` q8.

---

## Arreglos posteriores

- **Ícono exclusivo de núcleo de energía, armonización con el diseño de Nod e identidad de asistente ejecutivo**:
  - **`src/web/ui/nod-icons.ts`** y **`src/web/ui/common-icons.ts`**: diseño e integración del ícono vectorial exclusivo `JarvisCoreIcon` (`jarvisCorePath`), minimalista tipo núcleo de energía en el mismo lenguaje `16x16` (`strokeWidth: 1.25`) de Nod.
  - **`src/web/components/bots.tsx`**: reemplazo del ícono genérico de micrófono por `JarvisCoreIcon` en la última posición del menú lateral izquierdo (inmediatamente después de `Vault` en `sidebarItems` y como último elemento del panel lateral), con soporte de `Tooltip` en modo barra colapsada (`rail`) y sin alterar los demás módulos.
  - **`src/web/pages/jarvis/jarvis.css`** y **`src/web/pages/jarvis/index.tsx`**: emblema `JarvisCoreIcon` en la cabecera y alineación completa con los tokens CSS de Nod (`--surface-base`, `--surface-raised`, `--color-text`, `--border`, `--card-radius`, `--shadow-composer`, etc.) con soporte nativo para tema claro y tema oscuro (`:root[data-theme='dark']`).
  - **`src/runtime/prompt.ts`**: enriquecimiento de la identidad de JARVIS (solo cuando `context.jarvis === true`, dejando a Nod normal intacto) como asistente inteligente de alto nivel orientado a análisis, organización/ejecución de tareas, toma de decisiones, gestión de proyectos y continuidad contextual.
  - **`tests/jarvis.test.ts`**: pruebas adicionales para posición en barra lateral tras `Vault`, validez del ícono `jarvisCorePath` y aislamiento total del prompt de JARVIS frente al chat normal de Nod.
- **Instalador Windows de un solo doble clic (`scripts/windows/Instalar-JARVIS.cmd`, `scripts/windows/bootstrap.ps1`, `scripts/windows/instalar-jarvis.ps1`)**:
  - Instala automáticamente Git, Node.js 24+ y Docker Desktop vía `winget` si faltan, refresca el `PATH`, clona la rama `jarvis` en `%USERPROFILE%\Proyectos\nod`, espera a Docker Desktop, soporta Node 26 / Docker Compose v2+ y muestra progreso en vivo.
- **Corrección de respuestas tardías o silenciadas después de «Déjame revisar»**:
  - **`src/web/pages/jarvis/use-jarvis-voice.ts`**: reutiliza un `AudioContext` desbloqueado por interacción del usuario y nunca enlaza el audio a un `AudioContext` suspendido en Chrome (evitando que las respuestas que tardan más de 5 s salgan mudas).
  - **`src/server/thread.ts`**: la adjunción del audio hablado en turnos de JARVIS ahora corre en segundo plano para no retrasar la entrega de la respuesta ni competir con la reproducción inmediata en el navegador.
  - **`src/server/speech.ts`**: caché acotada en memoria (24 entradas, 5 min, textos <= 600 caracteres) para evitar doble síntesis de CPU en frases repetidas («Déjame revisar.») y reutilizar el audio en el mensaje guardado.
  - **`src/server/trust.ts`**: `inNod` reconoce `web:jarvis` junto con `web`.
  - **`src/web/pages/jarvis/index.tsx`**: reproduce el resto del resumen hablado tras la primera frase en streaming, reutiliza adjuntos de audio existentes y muestra claramente en pantalla cualquier error si un turno falla.
- **Eliminación de `TimeoutError (code 23)` al hablar en PCs de 8 GB RAM**:
  - **`src/providers/local-speech/worker.ts`** y **`src/providers/local-speech/cache.ts`**: la síntesis de voz (Kokoro) ya no carga ni verifica `whisper-small` (~600 MB RAM) cuando solo se va a hablar, y acota los hilos ONNX de Kokoro (`intraOpNumThreads: 2`).
  - **`src/server/speech.ts`**, **`src/server/jarvis.ts`** y **`src/server/thread.ts`**: deduplicación de síntesis simultáneas idénticas (`inFlightSynthesis`) y margen de timeout de 120 s para evitar reiniciar el worker en frío.
- **Modo de voz instantánea en español (0 CPU / < 0.3 s) para equipos de 8 GB RAM**:
  - **`src/shared/jarvis.ts`**, **`src/server/audio-messages.ts`**, **`src/server/app.ts`** y **`src/server/thread.ts`**: soporte del canal ligero `web:jarvis-fast` que omite la síntesis pesada de Kokoro en CPU cuando se usa voz instantánea del navegador.
  - **`src/web/pages/jarvis/use-jarvis-voice.ts`**, **`src/web/pages/jarvis/jarvis-prefs.ts`** y **`src/web/pages/jarvis/index.tsx`**: selector `Voz: Instantánea (español)` (por defecto, usando `window.speechSynthesis` en español con respuesta inmediata, 0 MB extra de RAM y pausa anti-eco de 500 ms al reactivar micrófono) o `Alex local (CPU)` intercambiable en un clic.
- **Corrección de sonido en Chrome para Windows, botón «Probar sonido» y textos completos en Conversación**:
  - **`src/web/pages/jarvis/use-jarvis-voice.ts`**: evita el fallo de Chrome donde `speechSynthesis.cancel()` inmediatamente antes de `speak()` descarta el audio (espera 60 ms solo cuando hay audio activo y llama `resume()` si está pausado), prioriza voces locales de Windows en español (`localService === true`) frente a voces remotas que se atascan, y muestra avisos claros si Chrome bloquea el sonido (`not-allowed` u otros errores).
  - **`src/web/pages/jarvis/index.tsx`**: agrega el botón **«Probar sonido»** en la barra superior de JARVIS para desbloquear el audio en Chrome y verificar la voz con un clic.
  - **`src/web/pages/jarvis/jarvis.css`** y **`src/web/pages/jarvis/jarvis-cards.tsx`**: elimina el recorte de 4 líneas (`line-clamp: 4`) en `.jarvis-convo-text` y conserva los saltos de línea en la tarjeta `Conversación` para leer instrucciones completas haciendo scroll interno sin `...`.
- **Liberación automática del puerto `4310` (`EADDRINUSE`) al apagar o actualizar JARVIS en Windows**:
  - **`scripts/windows/apagar-jarvis.ps1`** y **`scripts/windows/instalar-jarvis.ps1`**: detectan y detienen el proceso exacto que escucha en el puerto TCP `4310` (`Get-NetTCPConnection` / `netstat` + `taskkill /T /F`) y esperan a que el puerto quede libre antes de iniciar Nod.
