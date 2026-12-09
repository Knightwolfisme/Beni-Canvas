import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { WebrtcProvider } from 'y-webrtc';

const AWARENESS_THROTTLE_MS = 66; // ~15Hz

export interface PeerCursor {
  clientId: number;
  user: { name: string; color: string };
  cursor?: { x: number; y: number };
}

export type SyncStatus = 'connecting' | 'connected' | 'disconnected';

export function useWebrtcYjsProvider(canvasId: string, userName: string, color: string) {
  const doc = useMemo(() => new Y.Doc(), [canvasId]);

  const providerRef = useRef<WebrtcProvider | null>(null);
  const lastAwarenessSentRef = useRef<number>(0);
  const trailingTimerRef = useRef<number | null>(null);
  const pendingCursorRef = useRef<{ x: number; y: number } | null>(null);

  const [status, setStatus] = useState<SyncStatus>('disconnected');
  const [webrtcPeerCount, setWebrtcPeerCount] = useState<number>(0);
  const [peers, setPeers] = useState<Record<number, PeerCursor>>({});

  useEffect(() => {
    setPeers({});
    setWebrtcPeerCount(0);

    const roomName = canvasId.trim();
    if (!roomName) {
      setStatus('disconnected');
      return;
    }

    setStatus('connecting');
    const provider = new WebrtcProvider(roomName, doc, {
      filterBcConns: false,
    });
    providerRef.current = provider;

    const { awareness } = provider;
    awareness.setLocalStateField('user', { name: userName, color });

    const syncPeersFromAwareness = () => {
      const nextPeers: Record<number, PeerCursor> = {};
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === doc.clientID) return;
        if (state && typeof state === 'object' && state.user) {
          nextPeers[clientId] = {
            clientId,
            user: state.user as { name: string; color: string },
            cursor: state.cursor as { x: number; y: number } | undefined,
          };
        }
      });
      setPeers(nextPeers);
    };

    const handleStatus = (event: { connected: boolean }) => {
      setStatus(event.connected ? 'connected' : 'disconnected');
    };

    const handlePeers = (event: { webrtcPeers: string[]; bcPeers: string[] }) => {
      setWebrtcPeerCount(event.webrtcPeers.length);
    };

    provider.on('status', handleStatus);
    provider.on('peers', handlePeers);
    awareness.on('change', syncPeersFromAwareness);

    if (provider.connected) {
      setStatus('connected');
    }
    syncPeersFromAwareness();

    return () => {
      provider.off('status', handleStatus);
      provider.off('peers', handlePeers);
      awareness.off('change', syncPeersFromAwareness);

      if (trailingTimerRef.current !== null) {
        window.clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingCursorRef.current = null;

      if (providerRef.current === provider) {
        providerRef.current = null;
      }
      provider.destroy();
    };
  }, [doc, canvasId, userName, color]);

  const sendCursorAwareness = useCallback((x: number, y: number) => {
    const provider = providerRef.current;
    if (!provider) return;
    provider.awareness.setLocalStateField('cursor', { x, y });
  }, []);

  const broadcastCursor = useCallback((x: number, y: number) => {
    if (!providerRef.current) return;

    const now = performance.now();
    const elapsed = now - lastAwarenessSentRef.current;

    if (elapsed >= AWARENESS_THROTTLE_MS) {
      if (trailingTimerRef.current !== null) {
        window.clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingCursorRef.current = null;
      lastAwarenessSentRef.current = now;
      sendCursorAwareness(x, y);
      return;
    }

    pendingCursorRef.current = { x, y };
    if (trailingTimerRef.current === null) {
      trailingTimerRef.current = window.setTimeout(() => {
        trailingTimerRef.current = null;
        const pending = pendingCursorRef.current;
        pendingCursorRef.current = null;
        if (pending) {
          lastAwarenessSentRef.current = performance.now();
          sendCursorAwareness(pending.x, pending.y);
        }
      }, AWARENESS_THROTTLE_MS - elapsed);
    }
  }, [sendCursorAwareness]);

  return { doc, status, webrtcPeerCount, peers, broadcastCursor };
}
