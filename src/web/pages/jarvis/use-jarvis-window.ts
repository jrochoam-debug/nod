import { useCallback, useEffect, useRef, useState } from 'react';
import type { JarvisWindowState } from '../../../shared/jarvis';
import { post } from '../../lib/api';

function createWindowId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replaceAll('-', '');
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export function useJarvisWindow(onYieldControl?: () => void) {
  const windowIdRef = useRef<string>(createWindowId());
  const yieldRef = useRef(onYieldControl);
  yieldRef.current = onYieldControl;
  const [isActive, setIsActive] = useState(true);
  const [claiming, setClaiming] = useState(false);

  const applyOwner = useCallback((activeWindowId: string | null) => {
    const mine = activeWindowId === null || activeWindowId === windowIdRef.current;
    setIsActive((prev) => {
      if (prev && !mine) yieldRef.current?.();
      return mine;
    });
  }, []);

  const claim = useCallback(async () => {
    setClaiming(true);
    try {
      const result = await post<JarvisWindowState>('/api/jarvis/window/claim', {
        windowId: windowIdRef.current,
      });
      applyOwner(result.activeWindowId);
    } catch {
      // Keep local control if server is temporarily unreachable
    } finally {
      setClaiming(false);
    }
  }, [applyOwner]);

  useEffect(() => {
    const id = windowIdRef.current;
    let disposed = false;

    const sendClaim = async () => {
      try {
        const result = await post<JarvisWindowState>('/api/jarvis/window/claim', {
          windowId: id,
        });
        if (!disposed) applyOwner(result.activeWindowId);
      } catch {}
    };

    const sendHeartbeat = async () => {
      if (disposed || document.hidden) return;
      try {
        const result = await post<JarvisWindowState>('/api/jarvis/window/heartbeat', {
          windowId: id,
        });
        if (!disposed) applyOwner(result.activeWindowId);
      } catch {}
    };

    const release = () => {
      const payload = JSON.stringify({ windowId: id });
      try {
        if (typeof navigator.sendBeacon === 'function') {
          navigator.sendBeacon(
            '/api/jarvis/window/release',
            new Blob([payload], { type: 'application/json' }),
          );
          return;
        }
      } catch {}
      void fetch('/api/jarvis/window/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => {});
    };

    void sendClaim();
    const timer = window.setInterval(() => {
      void sendHeartbeat();
    }, 5_000);

    const onWindowEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ activeWindowId?: string | null }>).detail;
      applyOwner(detail?.activeWindowId ?? null);
    };

    const onVisibility = () => {
      if (!document.hidden) void sendHeartbeat();
    };

    window.addEventListener('nod:jarvis-window', onWindowEvent);
    window.addEventListener('pagehide', release);
    window.addEventListener('beforeunload', release);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('nod:jarvis-window', onWindowEvent);
      window.removeEventListener('pagehide', release);
      window.removeEventListener('beforeunload', release);
      document.removeEventListener('visibilitychange', onVisibility);
      release();
    };
  }, [applyOwner]);

  return {
    windowId: windowIdRef.current,
    isActive,
    claiming,
    takeOver: claim,
  };
}
