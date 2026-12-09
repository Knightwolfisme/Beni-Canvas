import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html, RoundedBox, TransformControls } from '@react-three/drei';
import * as THREE from 'three';
import { EntityData, TransformComponent } from '../types/ecs';

const GIZMO_SYNC_THROTTLE_MS = 66; // ~15Hz

interface EntityProps {
  data: EntityData;
  isSelected: boolean;
  onSelect: (entityId: string) => void;
  onTransformChange?: (entityId: string, transform: TransformComponent) => void;
  onDragStateChange?: (dragging: boolean) => void;
}

export const Entity: React.FC<EntityProps> = ({ data, isSelected, onSelect, onTransformChange, onDragStateChange }) => {
  const groupRef = useRef<THREE.Group>(null!);
  const isDraggingRef = useRef<boolean>(false);
  const lastSyncSentRef = useRef<number>(0);

  const transform = data.Transform || { position: [0, 0.5, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };

  // Keep initial transform props stable so parent re-renders don't snap the mesh mid-lerp or mid-drag.
  const [initialPosition] = useState<[number, number, number]>(() => transform.position);
  const [initialRotation] = useState<[number, number, number]>(() => transform.rotation);
  const [initialScale] = useState<[number, number, number]>(() => transform.scale);

  const targetPos = useMemo(() => new THREE.Vector3(), []);
  const targetScale = useMemo(() => new THREE.Vector3(), []);

  useEffect(() => {
    if (!isSelected && isDraggingRef.current) {
      isDraggingRef.current = false;
      onDragStateChange?.(false);
    }
  }, [isSelected, onDragStateChange]);

  useEffect(() => {
    return () => {
      if (isDraggingRef.current) {
        isDraggingRef.current = false;
        onDragStateChange?.(false);
      }
    };
  }, [onDragStateChange]);

  useFrame((_, delta) => {
    if (!groupRef.current || isDraggingRef.current) return;
    const lerpFactor = Math.min(1, delta * 18);
    targetPos.set(...transform.position);
    targetScale.set(...transform.scale);
    groupRef.current.position.lerp(targetPos, lerpFactor);
    groupRef.current.rotation.set(...transform.rotation);
    groupRef.current.scale.lerp(targetScale, lerpFactor);
  });

  const emitTransform = () => {
    if (!groupRef.current || !onTransformChange) return;
    const pos = groupRef.current.position;
    const nextPos: [number, number, number] = [
      Number(pos.x.toFixed(3)),
      Number(pos.y.toFixed(3)),
      Number(pos.z.toFixed(3)),
    ];
    onTransformChange(data.entityId, {
      position: nextPos,
      rotation: transform.rotation,
      scale: transform.scale,
    });
  };

  const handleGizmoMouseDown = () => {
    isDraggingRef.current = true;
    onDragStateChange?.(true);
  };

  const handleGizmoObjectChange = () => {
    if (!isDraggingRef.current) return;
    const now = performance.now();
    if (now - lastSyncSentRef.current < GIZMO_SYNC_THROTTLE_MS) return;
    lastSyncSentRef.current = now;
    emitTransform();
  };

  const handleGizmoMouseUp = () => {
    isDraggingRef.current = false;
    onDragStateChange?.(false);
    if (!groupRef.current) return;
    const pos = groupRef.current.position;
    const [tx, ty, tz] = transform.position;
    if (
      Math.abs(pos.x - tx) > 0.001 ||
      Math.abs(pos.y - ty) > 0.001 ||
      Math.abs(pos.z - tz) > 0.001
    ) {
      lastSyncSentRef.current = performance.now();
      emitTransform();
    }
  };

  const metric = data.CloudMetric;
  const mesh = data.PrimitiveMesh || { geometry: 'box', color: '#38bdf8' };
  const towerHeight = metric ? Math.max(0.6, Math.min(6, metric.invocations / 40)) : 1;
  const activeColor = metric && metric.errorRate > 0.1 ? '#ef4444' : isSelected ? '#facc15' : mesh.color;

  return (
    <>
      <group
        ref={groupRef}
        position={initialPosition}
        rotation={initialRotation}
        scale={initialScale}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(data.entityId);
        }}
      >
        {mesh.geometry === 'duck_chassis' ? (
          <group>
            <RoundedBox args={[1.2, 0.7, 1.5]} radius={0.12} position={[0, 0.65, 0]} castShadow>
              <meshStandardMaterial color="#f59e0b" metalness={0.3} roughness={0.4} />
            </RoundedBox>
            <RoundedBox args={[0.7, 0.45, 0.6]} radius={0.08} position={[0, 1.25, 0.35]} castShadow>
              <meshStandardMaterial color="#1e293b" />
            </RoundedBox>
            <mesh position={[-0.75, 0.35, 0]} rotation={[0, 0, Math.PI / 2]} castShadow>
              <cylinderGeometry args={[0.35, 0.35, 0.22, 24]} />
              <meshStandardMaterial color="#0f172a" roughness={0.8} />
            </mesh>
            <mesh position={[0.75, 0.35, 0]} rotation={[0, 0, Math.PI / 2]} castShadow>
              <cylinderGeometry args={[0.35, 0.35, 0.22, 24]} />
              <meshStandardMaterial color="#0f172a" roughness={0.8} />
            </mesh>
          </group>
        ) : (
          <mesh position={[0, towerHeight / 2, 0]} castShadow receiveShadow>
            {mesh.geometry === 'sphere' && <sphereGeometry args={[0.65, 32, 32]} />}
            {mesh.geometry === 'cylinder' && <cylinderGeometry args={[0.5, 0.5, towerHeight, 24]} />}
            {mesh.geometry === 'torus' && <torusGeometry args={[0.6, 0.22, 16, 32]} />}
            {mesh.geometry === 'box' && <boxGeometry args={[1, towerHeight, 1]} />}
            <meshStandardMaterial
              color={activeColor}
              emissive={isSelected || (metric && metric.errorRate > 0.1) ? activeColor : '#000000'}
              emissiveIntensity={isSelected ? 0.35 : metric && metric.errorRate > 0.1 ? 0.5 : 0}
              wireframe={mesh.wireframe}
              roughness={0.35}
              metalness={0.25}
            />
          </mesh>
        )}
        <Html position={[0, towerHeight + 0.9, 0]} center distanceFactor={12}>
          <div style={{ background: 'rgba(15, 23, 42, 0.88)', border: `1px solid ${isSelected ? '#facc15' : '#334155'}`, borderRadius: 8, padding: '4px 10px', color: '#f8fafc', fontSize: 11, whiteSpace: 'nowrap', pointerEvents: 'none' }}>
            <div style={{ fontWeight: 700 }}>{metric?.label || data.entityId}</div>
            {metric && (
              <div style={{ color: metric.errorRate > 0.1 ? '#f87171' : '#34d399', fontSize: 10 }}>
                {metric.invocations} req/s · p99 {metric.latencyP99}ms · err {(metric.errorRate * 100).toFixed(0)}%
              </div>
            )}
          </div>
        </Html>
      </group>
      {isSelected && (
        <TransformControls
          object={groupRef}
          mode="translate"
          showX
          showY={false}
          showZ
          onMouseDown={handleGizmoMouseDown}
          onObjectChange={handleGizmoObjectChange}
          onMouseUp={handleGizmoMouseUp}
        />
      )}
    </>
  );
};
