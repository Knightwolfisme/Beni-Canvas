import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { joinRoom, Room } from '@trystero-p2p/mqtt';

const AWARENESS_THROTTLE_MS = 66; // ~15Hz
const APP_ID = 'beni-canvas-p2p-v1';
const MQTT_RELAYS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

export interface PeerCursor {
  clientId: number;
  user: { name: string; color: string };
  cursor?: { x: number; y: number };
}

export type SyncStatus = 'connecting' | 'connected' | 'disconnected';

type BcMessage =
  | { type: 'sync'; senderClientId: number; data: Uint8Array }
  | { type: 'awareness'; senderClientId: number; data: Uint8Array }
  | { type: 'query-awareness'; senderClientId: number }
  | { type: 'bye'; senderClientId: number };

function toUint8(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return new Uint8Array(0);
}

function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  const enc = encoding.createEncoder();
  syncProtocol.writeSyncStep1(enc, doc);
  return encoding.toUint8Array(enc);
}

function encodeSyncStep2(doc: Y.Doc): Uint8Array {
  const enc = encoding.createEncoder();
  syncProtocol.writeSyncStep2(enc, doc);
  return encoding.toUint8Array(enc);
}

function encodeDocUpdate(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  syncProtocol.writeUpdate(enc, update);
  return encoding.toUint8Array(enc);
}

function encodeAwarenessPacket(clientId: number, update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, clientId);
  encoding.writeVarUint8Array(enc, update);
  return encoding.toUint8Array(enc);
}

export function useWebrtcYjsProvider(canvasId: string, userName: string, color: string) {
  const doc = useMemo(() => new Y.Doc(), [canvasId]);
  const awareness = useMemo(() => new awarenessProtocol.Awareness(doc), [doc]);

  const awarenessRef = useRef<awarenessProtocol.Awareness>(awareness);
  awarenessRef.current = awareness;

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

    let cancelled = false;
    setStatus('connecting');
    awareness.setLocalStateField('user', { name: userName, color });

    const syncPeersFromAwareness = () => {
      if (cancelled) return;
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

    // 1. Same-browser instant tab sync via BroadcastChannel
    const bc: BroadcastChannel | null =
      typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel(`beni-canvas:${roomName}`)
        : null;

    const postBc = (msg: BcMessage) => {
      try {
        bc?.postMessage(msg);
      } catch {
        // Ignore closed channel errors during teardown.
      }
    };

    if (bc) {
      bc.onmessage = (event: MessageEvent<BcMessage>) => {
        const msg = event.data;
        if (!msg || msg.senderClientId === doc.clientID) return;

        if (msg.type === 'sync') {
          const reply = encoding.createEncoder();
          syncProtocol.readSyncMessage(decoding.createDecoder(toUint8(msg.data)), reply, doc, 'bc');
          if (encoding.length(reply) > 0) {
            postBc({ type: 'sync', senderClientId: doc.clientID, data: encoding.toUint8Array(reply) });
          }
        } else if (msg.type === 'awareness') {
          awarenessProtocol.applyAwarenessUpdate(awareness, toUint8(msg.data), 'bc');
        } else if (msg.type === 'query-awareness') {
          postBc({
            type: 'awareness',
            senderClientId: doc.clientID,
            data: awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]),
          });
        } else if (msg.type === 'bye') {
          awarenessProtocol.removeAwarenessStates(awareness, [msg.senderClientId], 'bc');
        }
      };

      postBc({ type: 'sync', senderClientId: doc.clientID, data: encodeSyncStep1(doc) });
      postBc({ type: 'sync', senderClientId: doc.clientID, data: encodeSyncStep2(doc) });
      postBc({
        type: 'awareness',
        senderClientId: doc.clientID,
        data: awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]),
      });
      postBc({ type: 'query-awareness', senderClientId: doc.clientID });
    }

    // 2. Cross-browser & cross-device WebRTC sync via live MQTT WSS signaling
    const room: Room = joinRoom(
      {
        appId: APP_ID,
        relayConfig: {
          urls: MQTT_RELAYS,
          warnOnRelayFailure: false,
        },
      },
      roomName
    );

    const syncAction = room.makeAction<Uint8Array>('ysync');
    const awAction = room.makeAction<Uint8Array>('yaw');
    const webrtcPeerToClientId = new Map<string, number>();

    const updateWebrtcPeerCount = () => {
      if (!cancelled) {
        setWebrtcPeerCount(Object.keys(room.getPeers()).length);
      }
    };

    room.ready
      .then(() => {
        if (!cancelled) setStatus('connected');
      })
      .catch(() => {
        // BroadcastChannel still keeps local tabs connected even if relays fail.
        if (!cancelled) setStatus(bc ? 'connected' : 'disconnected');
      });

    const unsubPeerJoin = room.onPeerJoin(({ peerId }) => {
      updateWebrtcPeerCount();
      void syncAction.send(encodeSyncStep1(doc), { target: peerId }).catch(() => {});
      void syncAction.send(encodeSyncStep2(doc), { target: peerId }).catch(() => {});
      const awBytes = awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]);
      void awAction.send(encodeAwarenessPacket(doc.clientID, awBytes), { target: peerId }).catch(() => {});
    });

    const unsubPeerLeave = room.onPeerLeave(({ peerId }) => {
      updateWebrtcPeerCount();
      const clientId = webrtcPeerToClientId.get(peerId);
      if (clientId !== undefined) {
        webrtcPeerToClientId.delete(peerId);
        awarenessProtocol.removeAwarenessStates(awareness, [clientId], 'webrtc');
      }
    });

    const unsubSyncMsg = syncAction.onMessage((raw, { peerId }) => {
      const reply = encoding.createEncoder();
      syncProtocol.readSyncMessage(decoding.createDecoder(toUint8(raw)), reply, doc, 'webrtc');
      if (encoding.length(reply) > 0) {
        void syncAction.send(encoding.toUint8Array(reply), { target: peerId }).catch(() => {});
      }
    });

    const unsubAwMsg = awAction.onMessage((raw, { peerId }) => {
      const dec = decoding.createDecoder(toUint8(raw));
      const remoteClientId = decoding.readVarUint(dec);
      const update = decoding.readVarUint8Array(dec);
      webrtcPeerToClientId.set(peerId, remoteClientId);
      awarenessProtocol.applyAwarenessUpdate(awareness, update, 'webrtc');
    });

    const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === 'bc' || origin === 'webrtc') return;
      const frame = encodeDocUpdate(update);
      postBc({ type: 'sync', senderClientId: doc.clientID, data: frame });
      if (Object.keys(room.getPeers()).length > 0) {
        void syncAction.send(frame).catch(() => {});
      }
    };

    const handleAwarenessUpdate = (
      changed: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown
    ) => {
      syncPeersFromAwareness();
      if (origin === 'bc' || origin === 'webrtc') return;
      const changedClients = changed.added.concat(changed.updated).concat(changed.removed);
      if (changedClients.length === 0) return;
      const update = awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients);
      postBc({ type: 'awareness', senderClientId: doc.clientID, data: update });
      if (Object.keys(room.getPeers()).length > 0) {
        void awAction.send(encodeAwarenessPacket(doc.clientID, update)).catch(() => {});
      }
    };

    const handleBeforeUnload = () => {
      postBc({ type: 'bye', senderClientId: doc.clientID });
    };

    doc.on('update', handleDocUpdate);
    awareness.on('update', handleAwarenessUpdate);
    window.addEventListener('beforeunload', handleBeforeUnload);
    syncPeersFromAwareness();

    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      doc.off('update', handleDocUpdate);
      awareness.off('update', handleAwarenessUpdate);

      if (trailingTimerRef.current !== null) {
        window.clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingCursorRef.current = null;

      postBc({ type: 'bye', senderClientId: doc.clientID });
      bc?.close();

      unsubPeerJoin();
      unsubPeerLeave();
      unsubSyncMsg();
      unsubAwMsg();
      void room.leave();
    };
  }, [doc, awareness, canvasId, userName, color]);

  const sendCursorAwareness = useCallback((x: number, y: number) => {
    awarenessRef.current.setLocalStateField('cursor', { x, y });
  }, []);

  const broadcastCursor = useCallback((x: number, y: number) => {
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
