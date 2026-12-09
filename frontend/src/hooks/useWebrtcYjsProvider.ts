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
const MAX_SEEN_IDS = 300;

interface BrokerConfig {
  url: string;
  username?: string;
  password?: string;
}

const MQTT_BROKERS: BrokerConfig[] = [
  { url: 'wss://public.cloud.shiftr.io', username: 'public', password: 'public' },
  { url: 'wss://broker.emqx.io:8084/mqtt' },
];

export interface PeerCursor {
  clientId: number;
  user: { name: string; color: string };
  cursor?: { x: number; y: number };
}

export type SyncStatus = 'connecting' | 'connected' | 'disconnected';

type WireMessage =
  | { id: string; t: 'hello'; s: number; sync1: string; aw: string }
  | { id: string; t: 'sync'; s: number; d: string }
  | { id: string; t: 'aw'; s: number; d: string }
  | { id: string; t: 'bye'; s: number };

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

    // 2. Cross-laptop & cross-network sync via parallel MQTT WSS relays (port 443 + port 8084)
    const topic = `beni-canvas/knightwolfisme/v1/${encodeURIComponent(roomName)}`;
    const clients: { client: MqttClient; subscribed: boolean }[] = [];
    const seenIds: string[] = [];
    const seenIdSet = new Set<string>();
    let seq = 0;

    const nextMsgId = () => `${doc.clientID}-${++seq}-${Math.random().toString(36).slice(2, 6)}`;

    const markSeen = (id: string): boolean => {
      if (seenIdSet.has(id)) return false;
      seenIdSet.add(id);
      seenIds.push(id);
      if (seenIds.length > MAX_SEEN_IDS) {
        const oldest = seenIds.shift();
        if (oldest) seenIdSet.delete(oldest);
      }
      return true;
    };

    const updateRelayStatus = () => {
      if (cancelled) return;
      const anyConnected = clients.some((entry) => entry.subscribed && entry.client.connected);
      setRelayConnected(anyConnected);
      setStatus(anyConnected || bc ? 'connected' : 'connecting');
    };

    const publishWire = (msg: WireMessage) => {
      const payload = JSON.stringify(msg);
      for (const entry of clients) {
        if (entry.subscribed && entry.client.connected) {
          entry.client.publish(topic, payload, { qos: 0 });
        }
      }
    };

    const publishToEntry = (entry: { client: MqttClient; subscribed: boolean }, msg: WireMessage) => {
      if (entry.subscribed && entry.client.connected) {
        entry.client.publish(topic, JSON.stringify(msg), { qos: 0 });
      }
    };

    for (const broker of MQTT_BROKERS) {
      const client = mqtt.connect(broker.url, {
        clientId: `beni-${doc.clientID}-${Math.random().toString(16).slice(2, 8)}`,
        username: broker.username,
        password: broker.password,
        clean: true,
        connectTimeout: 8_000,
        reconnectPeriod: 4_000,
        keepalive: 25,
        will: {
          topic,
          payload: JSON.stringify({ id: nextMsgId(), t: 'bye', s: doc.clientID }) as unknown as Buffer,
          qos: 0,
          retain: false,
        },
      });
      const entry = { client, subscribed: false };
      clients.push(entry);

      client.on('connect', () => {
        if (cancelled) return;
        client.subscribe(topic, { qos: 0 }, (err) => {
          if (cancelled) return;
          if (err) {
            entry.subscribed = false;
            updateRelayStatus();
            return;
          }
          entry.subscribed = true;
          updateRelayStatus();

          publishToEntry(entry, {
            id: nextMsgId(),
            t: 'hello',
            s: doc.clientID,
            sync1: uint8ToBase64(encodeSyncStep1(doc)),
            aw: uint8ToBase64(awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID])),
          });
        });
      });

      client.on('close', () => {
        if (cancelled) return;
        entry.subscribed = false;
        updateRelayStatus();
      });

      client.on('offline', () => {
        if (cancelled) return;
        entry.subscribed = false;
        updateRelayStatus();
      });

      client.on('error', () => {
        // Ignore single-broker errors when parallel brokers are available.
      });

      client.on('message', (_recvTopic, rawPayload) => {
        if (cancelled) return;
        try {
          const text = new TextDecoder().decode(toUint8(rawPayload));
          const msg = JSON.parse(text) as WireMessage;
          if (!msg || typeof msg.s !== 'number' || msg.s === doc.clientID) return;
          if (msg.id && !markSeen(msg.id)) return;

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
                publishWire({ id: nextMsgId(), t: 'sync', s: doc.clientID, d: uint8ToBase64(encoding.toUint8Array(reply)) });
              }
            }
            publishWire({ id: nextMsgId(), t: 'sync', s: doc.clientID, d: uint8ToBase64(encodeSyncStep1(doc)) });
            if (msg.aw) {
              awarenessProtocol.applyAwarenessUpdate(awareness, base64ToUint8(msg.aw), 'mqtt');
            }
            publishWire({
              id: nextMsgId(),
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
              publishWire({ id: nextMsgId(), t: 'sync', s: doc.clientID, d: uint8ToBase64(encoding.toUint8Array(reply)) });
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
    }

    const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === 'bc' || origin === 'mqtt') return;
      const frame = encodeDocUpdate(update);
      postBc({ type: 'sync', senderClientId: doc.clientID, data: frame });
      publishWire({ id: nextMsgId(), t: 'sync', s: doc.clientID, d: uint8ToBase64(frame) });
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
      publishWire({ id: nextMsgId(), t: 'aw', s: doc.clientID, d: uint8ToBase64(update) });
    };

    const heartbeatTimer = window.setInterval(() => {
      const awUpdate = awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]);
      postBc({ type: 'awareness', senderClientId: doc.clientID, data: awUpdate });
      publishWire({ id: nextMsgId(), t: 'aw', s: doc.clientID, d: uint8ToBase64(awUpdate) });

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
      publishWire({ id: nextMsgId(), t: 'bye', s: doc.clientID });
    };

    doc.on('update', handleDocUpdate);
    awareness.on('update', handleAwarenessUpdate);
    window.addEventListener('beforeunload', handleBeforeUnload);
    syncPeersFromAwareness();

    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.clearInterval(heartbeatTimer);
      doc.off('update', handleDocUpdate);
      awareness.off('update', handleAwarenessUpdate);

      if (trailingTimerRef.current !== null) {
        window.clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingCursorRef.current = null;

      postBc({ type: 'bye', senderClientId: doc.clientID });
      bc?.close();

      publishWire({ id: nextMsgId(), t: 'bye', s: doc.clientID });
      for (const entry of clients) {
        entry.client.removeAllListeners();
        entry.client.end(true);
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
