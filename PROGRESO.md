# PROGRESO — Instalación de Nod + Interfaz de voz JARVIS

> Este archivo registra el avance paso a paso en la rama `jarvis` para poder retomarlo en cualquier chat nuevo de Antigravity.

## Estado actual

- **Repositorio:** `n8n-io/nod` clonado en `/home/antigravity/nod` (listo para publicar en GitHub `jrochoam-debug` y bajar a Windows en `C:\Users\<usuario>\Proyectos\nod`).
- **Rama activa:** `jarvis`
- **Entorno verificado:** `pnpm@10.34.5`, `typecheck` (0 errores), `oxlint` (0 errores), `check-architecture` (pasó).

## Checklist de avance

- [x] **Parte 1 — Código y exploración:** Clonar `n8n-io/nod`, crear rama `jarvis`, instalar dependencias, revisar arquitectura y documentación oficial de Windows (`NOD_VAULT_KEY`).
- [x] **Parte 2 — Backend JARVIS, voz local y tiempos límite:**
  - [x] Coordinador de ventana única en servidor (`/api/jarvis/window/*` + `/api/jarvis/launcher-status`).
  - [x] Endpoint de uso de hoy (`/api/jarvis/usage-today`) con costo real + equivalente a precios de API para planes como ChatGPT.
  - [x] Endpoint de síntesis rápida por frase (`/api/jarvis/speak`) y transcripción local directa (`/api/jarvis/transcribe`).
  - [x] Actualizar Whisper local a `onnx-community/whisper-small` (`q8`) con idioma forzado según la voz elegida (sin adivinar idioma).
  - [x] Canal `jarvis` (`web:jarvis`): respuestas siempre en español, primer párrafo resumen hablado <= 300 caracteres (reescrito si se pasa), audio + texto guardados en un solo mensaje.
  - [x] Cierre automático de pestaña OAuth al conectar apps desde chat o JARVIS (`returnPaths.chat` -> `/connected.html`).
  - [x] Tiempos límite de 15 s en `memory_learn` (y en segundo plano desde JARVIS) y en `trust.check` (nunca aprueba por tiempo).
- [ ] **Parte 3 — Interfaz JARVIS (`/jarvis`) y núcleo WebGL:**
  - [ ] Entrada «JARVIS» al final de la barra lateral principal (no dentro de Settings) y ruta `/jarvis` en `access.ts` y `workspace.tsx`.
  - [ ] Diseño claro y futurista sin scroll en 3 columnas responsivas (ventana angosta oculta tarjetas).
  - [ ] Núcleo de energía WebGL GPU con 4 estados (en espera, escuchando, pensando, hablando), arranque animado corto, menor FPS en reposo, pausa en pestaña oculta y respeto a `prefers-reduced-motion`.
  - [ ] Tarjetas con datos reales de Nod: Hora y fecha, En curso, Esperando por ti, Programadas, Uso de hoy, Apps conectadas, Conversación (SOLICITUD / JARVIS), con estados vacíos en español y animaciones de pulso/barrido.
  - [ ] Franja de estado: modelo, voz, motor de escucha y tiempo de la última respuesta.
- [ ] **Parte 4 — Escucha y respuestas habladas:**
  - [ ] Chrome SpeechRecognition (`es-CO`) por defecto + Whisper local (`On this computer` en Settings → Voice & audio) como respaldo y opción.
  - [ ] Autoenvío tras silencio configurable (2–10 s, defecto 3 s) con aro alrededor del núcleo, extensión para frases incompletas, comandos «espera» / «un momento» / «envíalo» (excluidos del mensaje), botón «Enviar ya».
  - [ ] Deduplicación de resultados finales y palabras repetidas consecutivas; envío al cerrar micrófono solo si hubo voz; suma a tarea en curso; recuadro con adjuntos y drag-and-drop al núcleo + modo dictado.
  - [ ] Reproducción inmediata desde la primera frase con texto sincronizado bajo el núcleo, pausa automática del micrófono al hablar, botón «Callar» / tocar núcleo, frase de espera (> 3 s), avisos hablados de aprobaciones y tareas en segundo plano (una sola vez), aviso si no hay voz configurada.
- [ ] **Parte 5 — Ventana única y decisiones dentro de JARVIS:**
  - [ ] Bloqueo de ventanas secundarias («JARVIS está abierto en otra ventana» + botón para tomar control).
  - [ ] Tarjeta «Esperando por ti» separando aprobaciones (Aprobar/Rechazar), preguntas (habladas y respondibles por voz/texto) y pagos/navegador.
  - [ ] Vista pantalla completa dentro de JARVIS para navegador y pagos del Baúl con columna lateral (micrófono, Callar, Volver a JARVIS), protección contra «sí/adelante/apruebo» hablado en pagos (nunca pide CVV por voz) y botón «Empezar de cero».
- [ ] **Parte 6 — Scripts automáticos para Windows (instalación + accesos directos):**
  - [ ] `scripts/windows/instalar-jarvis.ps1` (requisitos, validación fuera de OneDrive/Escritorio/Documentos, `NOD_VAULT_KEY`, `pnpm start`, log con llave oculta, `Set-Clipboard`, accesos directos).
  - [ ] `scripts/windows/iniciar-jarvis.ps1` (arranca Docker Desktop y Nod, pregunta al servidor si JARVIS ya está abierto para enfocar Chrome o abrir app window).
  - [ ] `scripts/windows/apagar-jarvis.ps1` (detiene Nod y contenedores sin borrar datos).
  - [ ] `scripts/windows/crear-accesos-directos.ps1` (Escritorio + Menú Inicio, atajo `Ctrl + Alt + J`).
- [ ] **Parte 7 — Verificación final, documentación y publicación en GitHub:**
  - [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run build`, pruebas unitarias de JARVIS.
  - [ ] Escribir `CAMBIOS-JARVIS.md`.
  - [ ] Publicar rama `jarvis` en GitHub (`jrochoam-debug`) y entregar resumen final.
