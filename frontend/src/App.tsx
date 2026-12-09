import React, { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { Canvas } from '@react-three/fiber';
import { useWebrtcYjsProvider } from './hooks/useWebrtcYjsProvider';
import { SceneSync } from './engine/SceneSync';
import { TransformComponent } from './types/ecs';

const COLORS = ['#38bdf8', '#34d399', '#f472b6', '#fbbf24', '#a78bfa'];
const INPUT_DEBOUNCE_MS = 400;

function getInitialCanvasId(): string {
  const param = new URLSearchParams(window.location.search).get('canvasId')?.trim();
  return param || 'mission-control-1';
}

export default function App() {
  const [canvasIdInput, setCanvasIdInput] = useState<string>(getInitialCanvasId);
  const [canvasId, setCanvasId] = useState<string>(canvasIdInput);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);
  const [userName] = useState<string>(() => `Operator-${Math.floor(Math.random() * 900 + 100)}`);
  const [color] = useState<string>(() => COLORS[Math.floor(Math.random() * COLORS.length)]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const nextId = canvasIdInput.trim();
      setCanvasId((prev) => {
        if (prev !== nextId) setSelectedId(null);
        return nextId;
      });
      if (nextId) {
        const url = new URL(window.location.href);
        url.searchParams.set('canvasId', nextId);
        window.history.replaceState(null, '', url.toString());
      }
    }, INPUT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [canvasIdInput]);

  const { doc, status, relayConnected, peers, broadcastCursor } = useWebrtcYjsProvider(canvasId, userName, color);

  const spawnEntity = (type: 'robot' | 'lambda' | 'k8s') => {
    const yEntities = doc.getMap<Y.Map<unknown>>('entities');
    const id = `${type}-${Math.floor(Math.random() * 900 + 100)}`;
    const x = Number(((Math.random() - 0.5) * 10).toFixed(2));
    const z = Number(((Math.random() - 0.5) * 10).toFixed(2));

    doc.transact(() => {
      const entityMap = new Y.Map<unknown>();
      entityMap.set('Transform', { position: [x, 0, z], rotation: [0, 0, 0], scale: [1, 1, 1] });
      if (type === 'robot') {
        entityMap.set('PrimitiveMesh', { geometry: 'duck_chassis', color: '#f59e0b' });
        entityMap.set('CloudMetric', { label: `Beni-Duck (${id})`, serviceType: 'RobotJoint', invocations: 100, errorRate: 0.0, latencyP99: 12 });
      } else if (type === 'lambda') {
        entityMap.set('PrimitiveMesh', { geometry: 'box', color: '#38bdf8' });
        entityMap.set('CloudMetric', { label: `Node::Worker (${id})`, serviceType: 'Lambda', invocations: 140, errorRate: 0.02, latencyP99: 38 });
      } else {
        entityMap.set('PrimitiveMesh', { geometry: 'cylinder', color: '#a78bfa' });
        entityMap.set('CloudMetric', { label: `K8s::Pod (${id})`, serviceType: 'K8sPod', invocations: 220, errorRate: 0.18, latencyP99: 94 });
      }
      yEntities.set(id, entityMap);
    });
    setSelectedId(id);
  };

  const nudgeSelected = (dx: number, dz: number) => {
    if (!selectedId) return;
    const ent = doc.getMap<Y.Map<unknown>>('entities').get(selectedId);
    if (!ent) return;
    const prev = (ent.get('Transform') as TransformComponent) || { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
    doc.transact(() => {
      ent.set('Transform', {
        ...prev,
        position: [Number((prev.position[0] + dx).toFixed(3)), prev.position[1], Number((prev.position[2] + dz).toFixed(3))],
      });
    });
  };

  const peerCount = Object.keys(peers).length;
  const statusColor = status === 'connected' ? '#22c55e' : status === 'connecting' ? '#f59e0b' : '#ef4444';
  const syncLabel =
    status === 'disconnected'
      ? 'Offline'
      : status === 'connecting'
        ? 'Connecting Relay...'
        : peerCount > 0
          ? relayConnected
            ? `Relay Live (${peerCount} ${peerCount === 1 ? 'peer' : 'peers'})`
            : `Local Tabs (${peerCount} ${peerCount === 1 ? 'peer' : 'peers'})`
          : relayConnected
            ? 'Relay Ready (Solo)'
            : 'Local Only';

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: '#090d16' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 18px', background: '#111827', borderBottom: '1px solid #1f2937', gap: '12px', zIndex: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span title={syncLabel} style={{ width: 10, height: 10, borderRadius: '50%', background: statusColor }} />
          <strong>Beni-Duck Mission Control (3D ECS)</strong>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 12, color: '#9ca3af' }}>Room</span>
          <input
            value={canvasIdInput}
            onChange={(e) => setCanvasIdInput(e.target.value)}
            placeholder="mission-control-1"
            aria-label="Room ID"
            style={{ width: 180, padding: '6px 10px', borderRadius: 6, border: '1px solid #374151', background: '#030712', color: '#f9fafb', fontSize: 12 }}
          />
          <button
            onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.set('canvasId', canvasId || 'mission-control-1');
              void navigator.clipboard?.writeText(url.toString());
              setCopiedLink(true);
              window.setTimeout(() => setCopiedLink(false), 1800);
            }}
            style={btnStyle('#38bdf8')}
          >
            {copiedLink ? 'Copied!' : 'Copy Invite Link'}
          </button>
        </div>
        <div style={{ display: 'flex', gap: 14, fontSize: 12, alignItems: 'center' }}>
          <span>Sync: <strong style={{ color: '#38bdf8' }}>{syncLabel}</strong></span>
          <span>Operators: <strong style={{ color: '#34d399' }}>{peerCount + 1}</strong></span>
        </div>
      </header>
      <div style={{ position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)', display: 'flex', gap: 8, background: 'rgba(17, 24, 39, 0.92)', padding: '10px 14px', borderRadius: 12, border: '1px solid #374151', zIndex: 10 }}>
        <button onClick={() => spawnEntity('robot')} style={btnStyle('#f59e0b')}>+ Spawn Beni-Duck Twin</button>
        <button onClick={() => spawnEntity('lambda')} style={btnStyle('#38bdf8')}>+ Worker Node</button>
        <button onClick={() => spawnEntity('k8s')} style={btnStyle('#ef4444')}>+ K8s Error Tower</button>
        {selectedId && (
          <>
            <span style={{ borderLeft: '1px solid #374151', margin: '0 4px' }} />
            <button onClick={() => nudgeSelected(-1, 0)} style={btnStyle('#64748b')}>← X</button>
            <button onClick={() => nudgeSelected(1, 0)} style={btnStyle('#64748b')}>X →</button>
            <button onClick={() => nudgeSelected(0, -1)} style={btnStyle('#64748b')}>↑ Z</button>
            <button onClick={() => nudgeSelected(0, 1)} style={btnStyle('#64748b')}>Z ↓</button>
          </>
        )}
      </div>
      <div style={{ flex: 1 }}>
        <Canvas shadows camera={{ position: [8, 8, 10], fov: 50 }}>
          <SceneSync doc={doc} peers={peers} selectedId={selectedId} onSelect={setSelectedId} onPointerGroundMove={broadcastCursor} />
        </Canvas>
      </div>
    </div>
  );
}

function btnStyle(borderColor: string): React.CSSProperties {
  return { background: '#1f2937', color: '#f8fafc', border: `1px solid ${borderColor}`, borderRadius: 8, padding: '6px 12px', fontSize: 12, fontWeight: 600, cursor: 'pointer' };
}
