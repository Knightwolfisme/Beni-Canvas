import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import mqtt, { MqttClient } from 'mqtt';

const AWARENESS_THROTTLE_MS = 66; // ~15Hz
const HEARTBEAT_MS = 12_000;
const PEER_STALE_MS = 35_000;
const RELAY_FAILOVER_MS = 4_000;
const MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

export interface PeerCursor {
  clientId: number;
  user: { name: string; color: string };
  cursor?: { x: number; y: number };
}

export type SyncStatus = 'connecting' | 'connected' | 'disconnected';

type WireMessage =
  | { t: 'hello'; s: number; sync1: string; aw: string }
  | { t: 'sync'; s: number; d: string }
  | { t: 'aw'; s: number; d: string }
  | { t: 'bye'; s: number };

type BcMessage =
  | { type: 'sync'; senderClientId: number; data: Uint8Array }
  | { type: 'awareness'; senderClientId: number; data: Uint8Array }
  | { type: 'query-awareness'; senderClientId: number }
  | { type: 'bye'; senderClientId: number };

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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

export function useWebrtcYjsProvider(canvasId: string, userName: string, color: string) {
  const doc = useMemo(() => new Y.Doc(), [canvasId]);
  const awareness = useMemo(() => new awarenessProtocol.Awareness(doc), [doc]);

  const awarenessRef = useRef<awarenessProtocol.Awareness>(awareness);
  awarenessRef.current = awareness;

  const lastAwarenessSentRef = useRef<number>(0);
  const trailingTimerRef = useRef<number | null>(null);
  const pendingCursorRef = useRef<{ x: number; y: number } | null>(null);

  const [status, setStatus] = useState<SyncStatus>('disconnected');
  const [relayConnected, setRelayConnected] = useState<boolean>(false);
  const [peers, setPeers] = useState<Record<number, PeerCursor>>({});

  useEffect(() => {
    setPeers({});
    setRelayConnected(false);

    const roomName = canvasId.trim();
    if (!roomName) {
      setStatus('disconnected');
      return;
    }

    let cancelled = false;
    setStatus('connecting');
    awareness.setLocalStateField('user', { name: userName, color });

    const remoteLastSeen = new Map<number, number>();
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
        remoteLastSeen.set(msg.senderClientId, Date.now());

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
          remoteLastSeen.delete(msg.senderClientId);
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

    // 2. Cross-laptop & cross-network sync via MQTT over WSS (port 443/8084 TLS)
    const topic = `beni-canvas/knightwolfisme/v1/${encodeURIComponent(roomName)}`;
    let activeClient: MqttClient | null = null;
    let isSubscribed = false;
    let brokerIndex = 0;
    let failoverTimer: number | null = null;

    const publishWire = (msg: WireMessage) => {
      if (!activeClient || !activeClient.connected || !isSubscribed) return;
      activeClient.publish(topic, JSON.stringify(msg), { qos: 0 });
    };

    const connectToBroker = (index: number) => {
      if (cancelled) return;
      brokerIndex = index;
      isSubscribed = false;

      if (activeClient) {
        activeClient.removeAllListeners();
        activeClient.end(true);
        activeClient = null;
      }

      const brokerUrl = MQTT_BROKERS[index % MQTT_BROKERS.length];
      const client = mqtt.connect(brokerUrl, {
        clientId: `beni-${doc.clientID}-${Math.random().toString(16).slice(2, 8)}`,
        clean: true,
        connectTimeout: 8_000,
        reconnectPeriod: 3_000,
        keepalive: 25,
        will: {
          topic,
          payload: JSON.stringify({ t: 'bye', s: doc.clientID }) as unknown as Buffer,
          qos: 0,
          retain: false,
        },
      });
      activeClient = client;

      if (failoverTimer !== null) {
        window.clearTimeout(failoverTimer);
      }
      failoverTimer = window.setTimeout(() => {
        if (!cancelled && activeClient === client && !client.connected && index + 1 < MQTT_BROKERS.length) {
          connectToBroker(index + 1);
        }
      }, RELAY_FAILOVER_MS);

      client.on('connect', () => {
        if (cancelled || activeClient !== client) return;
        if (failoverTimer !== null) {
          window.clearTimeout(failoverTimer);
          failoverTimer = null;
        }
        client.subscribe(topic, { qos: 0 }, (err) => {
          if (cancelled || activeClient !== client) return;
          if (err) {
            setRelayConnected(false);
            return;
          }
          isSubscribed = true;
          setRelayConnected(true);
          setStatus('connected');

          publishWire({
            t: 'hello',
            s: doc.clientID,
            sync1: uint8ToBase64(encodeSyncStep1(doc)),
            aw: uint8ToBase64(awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID])),
          });
        });
      });

      client.on('close', () => {
        if (cancelled || activeClient !== client) return;
        isSubscribed = false;
        setRelayConnected(false);
        setStatus(bc ? 'connected' : 'connecting');
      });

      client.on('error', () => {
        if (cancelled || activeClient !== client) return;
        if (!client.connected && brokerIndex + 1 < MQTT_BROKERS.length) {
          connectToBroker(brokerIndex + 1);
        }
      });

      client.on('message', (_recvTopic, rawPayload) => {
        if (cancelled || activeClient !== client) return;
        try {
          const text = new TextDecoder().decode(toUint8(rawPayload));
          const msg = JSON.parse(text) as WireMessage;
          if (!msg || typeof msg.s !== 'number' || msg.s === doc.clientID) return;

          remoteLastSeen.set(msg.s, Date.now());

          if (msg.t === 'hello') {
            if (msg.sync1) {
              const reply = encoding.createEncoder();
              syncProtocol.readSyncMessage(
                decoding.createDecoder(base64ToUint8(msg.sync1)),
                reply,
                doc,
                'mqtt'
              );
              if (encoding.length(reply) > 0) {
                publishWire({ t: 'sync', s: doc.clientID, d: uint8ToBase64(encoding.toUint8Array(reply)) });
              }
            }
            publishWire({ t: 'sync', s: doc.clientID, d: uint8ToBase64(encodeSyncStep1(doc)) });
            if (msg.aw) {
              awarenessProtocol.applyAwarenessUpdate(awareness, base64ToUint8(msg.aw), 'mqtt');
            }
            publishWire({
              t: 'aw',
              s: doc.clientID,
              d: uint8ToBase64(awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID])),
            });
          } else if (msg.t === 'sync' && msg.d) {
            const reply = encoding.createEncoder();
            syncProtocol.readSyncMessage(
              decoding.createDecoder(base64ToUint8(msg.d)),
              reply,
              doc,
              'mqtt'
            );
            if (encoding.length(reply) > 0) {
              publishWire({ t: 'sync', s: doc.clientID, d: uint8ToBase64(encoding.toUint8Array(reply)) });
            }
          } else if (msg.t === 'aw' && msg.d) {
            awarenessProtocol.applyAwarenessUpdate(awareness, base64ToUint8(msg.d), 'mqtt');
          } else if (msg.t === 'bye') {
            remoteLastSeen.delete(msg.s);
            awarenessProtocol.removeAwarenessStates(awareness, [msg.s], 'mqtt');
          }
        } catch {
          // Ignore malformed relay packets.
        }
      });
    };

    connectToBroker(0);

    const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === 'bc' || origin === 'mqtt') return;
      const frame = encodeDocUpdate(update);
      postBc({ type: 'sync', senderClientId: doc.clientID, data: frame });
      publishWire({ t: 'sync', s: doc.clientID, d: uint8ToBase64(frame) });
    };

    const handleAwarenessUpdate = (
      changed: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown
    ) => {
      syncPeersFromAwareness();
      if (origin === 'bc' || origin === 'mqtt') return;
      const changedClients = changed.added.concat(changed.updated).concat(changed.removed);
      if (changedClients.length === 0) return;
      const update = awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients);
      postBc({ type: 'awareness', senderClientId: doc.clientID, data: update });
      publishWire({ t: 'aw', s: doc.clientID, d: uint8ToBase64(update) });
    };

    const heartbeatTimer = window.setInterval(() => {
      const awUpdate = awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]);
      postBc({ type: 'awareness', senderClientId: doc.clientID, data: awUpdate });
      publishWire({ t: 'aw', s: doc.clientID, d: uint8ToBase64(awUpdate) });

      const now = Date.now();
      const staleIds: number[] = [];
      remoteLastSeen.forEach((ts, cid) => {
        if (now - ts > PEER_STALE_MS) {
          staleIds.push(cid);
          remoteLastSeen.delete(cid);
        }
      });
      if (staleIds.length > 0) {
        awarenessProtocol.removeAwarenessStates(awareness, staleIds, 'mqtt');
      }
    }, HEARTBEAT_MS);

    const handleBeforeUnload = () => {
      postBc({ type: 'bye', senderClientId: doc.clientID });
      publishWire({ t: 'bye', s: doc.clientID });
    };

    doc.on('update', handleDocUpdate);
    awareness.on('update', handleAwarenessUpdate);
    window.addEventListener('beforeunload', handleBeforeUnload);
    syncPeersFromAwareness();

    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.clearInterval(heartbeatTimer);
      if (failoverTimer !== null) {
        window.clearTimeout(failoverTimer);
      }
      doc.off('update', handleDocUpdate);
      awareness.off('update', handleAwarenessUpdate);

      if (trailingTimerRef.current !== null) {
        window.clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingCursorRef.current = null;

      postBc({ type: 'bye', senderClientId: doc.clientID });
      bc?.close();

      publishWire({ t: 'bye', s: doc.clientID });
      if (activeClient) {
        activeClient.removeAllListeners();
        activeClient.end(true);
        activeClient = null;
      }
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

  return { doc, status, relayConnected, peers, broadcastCursor };
}
