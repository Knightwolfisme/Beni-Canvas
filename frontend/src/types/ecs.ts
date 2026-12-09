export interface TransformComponent {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

export interface PrimitiveMeshComponent {
  geometry: 'box' | 'sphere' | 'cylinder' | 'torus' | 'duck_chassis';
  color: string;
  wireframe?: boolean;
}

export interface CloudMetricComponent {
  label: string;
  serviceType: 'Lambda' | 'DynamoDB' | 'K8sPod' | 'RobotJoint';
  invocations: number;
  errorRate: number;
  latencyP99: number;
}

export interface EntityData {
  entityId: string;
  Transform?: TransformComponent;
  PrimitiveMesh?: PrimitiveMeshComponent;
  CloudMetric?: CloudMetricComponent;
}
