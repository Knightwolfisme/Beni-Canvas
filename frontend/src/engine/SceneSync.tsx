import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { Grid, OrbitControls } from '@react-three/drei';
import { Entity } from './Entity';
import { EntityData, TransformComponent } from '../types/ecs';
import { PeerCursor } from '../hooks/useWebrtcYjsProvider';

const POINTER_THROTTLE_MS = 66; // ~15Hz

interface SceneSyncProps {
  doc: Y.Doc;
  peers: Record<number, PeerCursor>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onPointerGroundMove: (x: number, z: number) => void;
}

export const SceneSync: React.FC<SceneSyncProps> = ({ doc, peers, selectedId, onSelect, onPointerGroundMove }) => {
  const [entities, setEntities] = useState<Record<string, EntityData>>({});
  const lastCursorSentRef = useRef<number>(0);
  const isGizmoDraggingRef = useRef<boolean>(false);
  const blockGroundClickRef = useRef<boolean>(false);

  useEffect(() => {
    const yEntities = doc.getMap<Y.Map<unknown>>('entities');
    const syncFromYjs = () => {
      const snapshot: Record<string, EntityData> = {};
      yEntities.forEach((yCompMap, entityId) => {
        if (yCompMap instanceof Y.Map) {
          snapshot[entityId] = { entityId, ...(yCompMap.toJSON() as Omit<EntityData, 'entityId'>) };
        }
      });
      setEntities(snapshot);
    };
    syncFromYjs();
    yEntities.observeDeep(syncFromYjs);
    return () => yEntities.unobserveDeep(syncFromYjs);
  }, [doc]);

  const handlePointerMove = (x: number, z: number) => {
    const now = performance.now();
    if (now - lastCursorSentRef.current < POINTER_THROTTLE_MS) return;
    lastCursorSentRef.current = now;
    onPointerGroundMove(Number(x.toFixed(2)), Number(z.toFixed(2)));
  };

  const handleEntityTransform = useCallback((entityId: string, nextTransform: TransformComponent) => {
    const ent = doc.getMap<Y.Map<unknown>>('entities').get(entityId);
    if (!ent) return;
    doc.transact(() => {
      ent.set('Transform', nextTransform);
    });
  }, [doc]);

  const handleDragStateChange = useCallback((dragging: boolean) => {
    isGizmoDraggingRef.current = dragging;
    if (!dragging) {
      // Suppress the click event fired right after pointerup on the gizmo.
      blockGroundClickRef.current = true;
      window.setTimeout(() => {
        blockGroundClickRef.current = false;
      }, 0);
    }
  }, []);

  return (
    <>
      <color attach="background" args={['#090d16']} />
      <hemisphereLight args={['#93c5fd', '#0f172a', 0.9]} />
      <ambientLight intensity={0.6} />
      <directionalLight position={[10, 16, 8]} intensity={1.4} castShadow />
      <OrbitControls makeDefault maxPolarAngle={Math.PI / 2.1} />
      <mesh
        rotation={[-Math.PI / 2, 0, 0]}
        position={[0, -0.01, 0]}
        receiveShadow
        onClick={(e) => {
          if (blockGroundClickRef.current || isGizmoDraggingRef.current || e.delta > 5) return;
          onSelect(null);
        }}
        onPointerMove={(e) => handlePointerMove(e.point.x, e.point.z)}
      >
        <planeGeometry args={[60, 60]} />
        <meshStandardMaterial color="#0f172a" roughness={0.9} />
      </mesh>
      <Grid args={[60, 60]} cellSize={1} cellThickness={0.6} cellColor="#1e293b" sectionSize={5} sectionThickness={1.2} sectionColor="#334155" fadeDistance={35} />
      {Object.values(entities).map((ent) => (
        <Entity
          key={ent.entityId}
          data={ent}
          isSelected={selectedId === ent.entityId}
          onSelect={onSelect}
          onTransformChange={handleEntityTransform}
          onDragStateChange={handleDragStateChange}
        />
      ))}
      {Object.values(peers).map((peer) => peer.cursor && (
        <group key={peer.clientId} position={[peer.cursor.x, 1.4, peer.cursor.y]}>
          <mesh>
            <coneGeometry args={[0.25, 0.6, 16]} />
            <meshStandardMaterial color={peer.user?.color || '#38bdf8'} emissive={peer.user?.color || '#38bdf8'} emissiveIntensity={0.6} />
          </mesh>
        </group>
      ))}
    </>
  );
};
