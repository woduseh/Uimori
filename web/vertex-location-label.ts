const named: Record<string, () => string> = {
  global: () => 'global (Google 자동 배치)',
  us: () => 'us (미국 다중 리전)',
  eu: () => 'eu (유럽 다중 리전)',
  'us-central1': () => 'us-central1 (아이오와)',
  'us-east4': () => 'us-east4 (버지니아 북부)',
  'europe-west4': () => 'europe-west4 (네덜란드)',
  'asia-northeast1': () => 'asia-northeast1 (도쿄)',
  'asia-northeast3': () => 'asia-northeast3 (서울)',
};

export function vertexLocationLabel(location: string): string {
  return named[location]?.() ?? location;
}
