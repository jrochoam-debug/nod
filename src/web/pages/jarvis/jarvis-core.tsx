import { useEffect, useRef, useState, type DragEvent } from 'react';
import type { JarvisCoreState } from '../../../shared/jarvis';

const vertexShaderSource = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const fragmentShaderSource = `
precision mediump float;
varying vec2 vUv;
uniform float uTime;
uniform float uAudio;
uniform float uBoot;
uniform vec3 uPrimary;
uniform vec3 uSecondary;
uniform float uPulseSpeed;
uniform float uRingSpin;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main() {
  vec2 p = vUv;
  float r = length(p);
  float angle = atan(p.y, p.x);

  float boot = smoothstep(0.0, 1.0, uBoot);
  float audio = clamp(uAudio, 0.0, 1.0);
  float breathe = 0.018 * sin(uTime * uPulseSpeed) + audio * 0.09;

  // Inner luminous plasma core
  float coreRadius = (0.24 + breathe) * (0.35 + 0.65 * boot);
  float coreField = smoothstep(coreRadius + 0.06, coreRadius - 0.09, r);
  float innerHot = exp(-r * r * (22.0 - audio * 7.5)) * boot;
  float plasmaWave = 0.5 + 0.5 * sin(r * 24.0 - uTime * (uPulseSpeed * 1.4) + sin(angle * 4.0 + uTime));

  // Concentric holographic rings
  float ring1R = (0.38 + audio * 0.045) * boot;
  float ring1Width = 0.011 + audio * 0.006;
  float ring1Arc = smoothstep(-0.35, 0.85, sin(angle * 3.0 + uTime * uRingSpin));
  float ring1 = smoothstep(ring1Width, 0.0, abs(r - ring1R)) * (0.45 + 0.55 * ring1Arc);

  float ring2R = (0.54 + audio * 0.06) * boot;
  float ring2Width = 0.008 + audio * 0.004;
  float ticks = smoothstep(0.35, 0.95, cos(angle * 24.0 - uTime * uRingSpin * 0.7));
  float ring2 = smoothstep(ring2Width, 0.0, abs(r - ring2R)) * (0.32 + 0.68 * ticks);

  float ring3R = (0.71 + audio * 0.03) * boot;
  float ring3 = smoothstep(0.006, 0.0, abs(r - ring3R)) * 0.42 * smoothstep(-0.1, 0.9, cos(angle * 2.0 + uTime * 0.5));

  // Audio-reactive orbital particles (32 GPU particles)
  float particles = 0.0;
  for (int i = 0; i < 32; i++) {
    float fi = float(i);
    float seed = hash21(vec2(fi, 7.13));
    float orbitR = (0.32 + seed * 0.48 + audio * (0.04 + 0.08 * seed)) * boot;
    float speed = (0.35 + seed * 0.85) * (mod(fi, 2.0) < 0.5 ? 1.0 : -1.0) * (1.0 + audio * 0.9);
    float a = seed * 6.28318 + uTime * speed * uRingSpin * 0.45;
    vec2 pos = vec2(cos(a), sin(a)) * orbitR;
    float d = length(p - pos);
    float sz = 0.010 + seed * 0.010 + audio * 0.009;
    particles += smoothstep(sz, 0.0, d) * (0.55 + 0.45 * sin(uTime * 2.4 + fi));
  }

  // Soft outer halo for light futuristic canvas
  float halo = exp(-r * r * 3.8) * (0.28 + audio * 0.30) * boot;

  vec3 col = vec3(0.0);
  col += mix(uPrimary, uSecondary, plasmaWave * 0.55) * (coreField * 0.88 + halo * 0.72);
  col += mix(uSecondary, vec3(1.0), 0.72) * innerHot * 0.95;
  col += mix(uPrimary, uSecondary, 0.5) * (ring1 * 0.9 + ring2 * 0.72 + ring3 * 0.48);
  col += mix(uSecondary, vec3(1.0), 0.35) * min(particles, 1.4) * 0.85;

  float alpha = clamp(
    coreField * 0.85 +
    innerHot * 0.95 +
    halo * 0.55 +
    ring1 * 0.85 +
    ring2 * 0.65 +
    ring3 * 0.42 +
    min(particles, 1.0) * 0.82,
    0.0,
    1.0
  ) * smoothstep(0.99, 0.78, r);

  gl_FragColor = vec4(col, alpha);
}
`;

const STATE_PALETTE: Record<
  JarvisCoreState,
  {
    primary: [number, number, number];
    secondary: [number, number, number];
    pulseSpeed: number;
    ringSpin: number;
    label: string;
  }
> = {
  idle: {
    primary: [0.47, 0.55, 0.66],
    secondary: [0.71, 0.78, 0.86],
    pulseSpeed: 1.2,
    ringSpin: 0.45,
    label: 'En espera',
  },
  listening: {
    primary: [0.14, 0.64, 0.95],
    secondary: [0.48, 0.82, 0.99],
    pulseSpeed: 2.3,
    ringSpin: 1.15,
    label: 'Escuchando',
  },
  thinking: {
    primary: [0.92, 0.58, 0.08],
    secondary: [0.99, 0.79, 0.28],
    pulseSpeed: 3.1,
    ringSpin: 1.75,
    label: 'Pensando',
  },
  speaking: {
    primary: [0.11, 0.42, 0.96],
    secondary: [0.22, 0.74, 0.98],
    pulseSpeed: 3.6,
    ringSpin: 1.45,
    label: 'Hablando',
  },
};

function compileShader(gl: WebGLRenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function initWebGlCore(gl: WebGLRenderingContext) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexShaderSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentShaderSource);
  if (!vs || !fs) return null;
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const pos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(pos);
  gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
  return {
    program,
    buffer,
    uniforms: {
      uTime: gl.getUniformLocation(program, 'uTime'),
      uAudio: gl.getUniformLocation(program, 'uAudio'),
      uBoot: gl.getUniformLocation(program, 'uBoot'),
      uPrimary: gl.getUniformLocation(program, 'uPrimary'),
      uSecondary: gl.getUniformLocation(program, 'uSecondary'),
      uPulseSpeed: gl.getUniformLocation(program, 'uPulseSpeed'),
      uRingSpin: gl.getUniformLocation(program, 'uRingSpin'),
    },
  };
}

export interface JarvisCoreProps {
  state: JarvisCoreState;
  audioLevelRef: React.MutableRefObject<number>;
  silenceProgress: number;
  silenceHeld: boolean;
  visualPaused: boolean;
  onTapCore(): void;
  onDropFiles(files: File[]): void;
}

export function JarvisCore({
  state,
  audioLevelRef,
  silenceProgress,
  silenceHeld,
  visualPaused,
  onTapCore,
  onDropFiles,
}: JarvisCoreProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const pausedRef = useRef(visualPaused);
  pausedRef.current = visualPaused;
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: false,
      powerPreference: 'default',
    });

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    let width = 300;
    let height = 300;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(180, Math.round(rect.width * dpr));
      height = Math.max(180, Math.round(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      if (gl) gl.viewport(0, 0, width, height);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const webgl = gl ? initWebGlCore(gl) : null;
    const program = webgl?.program ?? null;
    const buffer = webgl?.buffer ?? null;
    const uniforms = webgl?.uniforms ?? null;

    const ctx2d = !gl || !uniforms ? canvas.getContext('2d') : null;
    const startMs = performance.now();
    let lastDraw = 0;
    let smoothAudio = 0;
    let curPrimary: [number, number, number] = [...STATE_PALETTE[stateRef.current].primary];
    let curSecondary: [number, number, number] = [...STATE_PALETTE[stateRef.current].secondary];
    let rafId: number | null = null;

    const drawFrame = (now: number) => {
      const target = STATE_PALETTE[stateRef.current];
      const elapsed = (now - startMs) / 1000;
      const boot = reducedMotion ? 1 : Math.min(1, elapsed / 0.85);
      const rawAudio =
        stateRef.current === 'idle' ? 0 : Math.min(1, Math.max(0, audioLevelRef.current));
      smoothAudio += (rawAudio - smoothAudio) * 0.24;

      for (let i = 0; i < 3; i++) {
        curPrimary[i]! += (target.primary[i]! - curPrimary[i]!) * 0.12;
        curSecondary[i]! += (target.secondary[i]! - curSecondary[i]!) * 0.12;
      }

      if (gl && uniforms) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uniforms.uTime, reducedMotion ? 0 : elapsed);
        gl.uniform1f(uniforms.uAudio, reducedMotion ? 0 : smoothAudio);
        gl.uniform1f(uniforms.uBoot, boot);
        gl.uniform3fv(uniforms.uPrimary, curPrimary);
        gl.uniform3fv(uniforms.uSecondary, curSecondary);
        gl.uniform1f(uniforms.uPulseSpeed, target.pulseSpeed);
        gl.uniform1f(uniforms.uRingSpin, target.ringSpin);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      } else if (ctx2d) {
        const cx = width / 2;
        const cy = height / 2;
        const maxR = Math.min(cx, cy) * 0.82 * boot;
        ctx2d.clearRect(0, 0, width, height);
        const rgb = curPrimary.map((c) => Math.round(c * 255)).join(',');
        const grad = ctx2d.createRadialGradient(cx, cy, maxR * 0.08, cx, cy, maxR);
        grad.addColorStop(0, `rgba(255,255,255,0.95)`);
        grad.addColorStop(0.35, `rgba(${rgb},0.85)`);
        grad.addColorStop(1, `rgba(${rgb},0)`);
        ctx2d.fillStyle = grad;
        ctx2d.beginPath();
        ctx2d.arc(cx, cy, maxR * (0.78 + smoothAudio * 0.18), 0, Math.PI * 2);
        ctx2d.fill();
        ctx2d.strokeStyle = `rgba(${rgb},0.65)`;
        ctx2d.lineWidth = 2 * dpr;
        ctx2d.beginPath();
        ctx2d.arc(cx, cy, maxR * 0.58, 0, Math.PI * 2);
        ctx2d.stroke();
      }
    };

    const tick = (now: number) => {
      rafId = null;
      if (document.hidden || pausedRef.current) return;
      const minInterval = stateRef.current === 'idle' ? 56 : 22;
      if (now - lastDraw >= minInterval) {
        lastDraw = now;
        drawFrame(now);
      }
      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const schedule = () => {
      if (document.hidden || pausedRef.current) {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        return;
      }
      drawFrame(performance.now());
      if (!reducedMotion && rafId === null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const onVisibility = () => schedule();
    document.addEventListener('visibilitychange', onVisibility);
    schedule();

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      observer.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (gl) {
        if (buffer) gl.deleteBuffer(buffer);
        if (program) gl.deleteProgram(program);
      }
    };
  }, [audioLevelRef, state, visualPaused]);

  const radius = 128;
  const circumference = 2 * Math.PI * radius;
  const progressClamped = Math.min(1, Math.max(0, silenceProgress));
  const strokeOffset = circumference * (1 - progressClamped);
  const stateLabel = STATE_PALETTE[state].label;

  const handleDragOver = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!dragging) setDragging(true);
  };
  const handleDragLeave = () => setDragging(false);
  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setDragging(false);
    const files = [...event.dataTransfer.files];
    if (files.length) onDropFiles(files);
  };

  return (
    <div className="jarvis-core-stage" data-state={state} data-dragging={dragging || undefined}>
      <svg
        className="jarvis-silence-ring"
        viewBox="0 0 276 276"
        aria-hidden="true"
        data-active={progressClamped > 0 || silenceHeld || undefined}
        data-held={silenceHeld || undefined}
      >
        <circle className="jarvis-silence-track" cx="138" cy="138" r={radius} />
        <circle
          className="jarvis-silence-fill"
          cx="138"
          cy="138"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={strokeOffset}
        />
      </svg>
      <button
        type="button"
        className="jarvis-core-button"
        onClick={onTapCore}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        aria-label={
          state === 'speaking'
            ? 'Toca el núcleo para callar la voz de JARVIS'
            : `Núcleo de JARVIS: ${stateLabel}. Arrastra archivos aquí para adjuntarlos.`
        }
        title={
          state === 'speaking'
            ? 'Toca para callar la voz (la tarea sigue en curso)'
            : 'Arrastra archivos aquí para adjuntarlos'
        }
      >
        <canvas ref={canvasRef} className="jarvis-core-canvas" aria-hidden="true" />
      </button>
      <div className="jarvis-core-badge" role="status" aria-live="polite">
        <span className="jarvis-core-dot" aria-hidden="true" />
        <span>
          {dragging
            ? 'Suelta para adjuntar'
            : silenceHeld
              ? 'En espera (di «envíalo» para enviar)'
              : stateLabel}
        </span>
      </div>
    </div>
  );
}
