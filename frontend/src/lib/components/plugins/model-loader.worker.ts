import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

type ParseStlRequest = {
  type: 'parse-stl';
  bytes: ArrayBuffer;
};

type WorkerRequest = ParseStlRequest;

type WorkerSuccess = {
  ok: true;
  position: ArrayBuffer;
  normal: ArrayBuffer | null;
  index: ArrayBuffer | null;
};

type WorkerFailure = {
  ok: false;
  error: string;
};

type WorkerResponse = WorkerSuccess | WorkerFailure;

function parseStl(bytes: ArrayBuffer): WorkerResponse {
  try {
    const geometry = new STLLoader().parse(bytes);

    // Many programs write 0 0 0 for every normal, which would leave the model black.
    geometry.computeVertexNormals();

    const positionAttr = geometry.getAttribute('position');
    const normalAttr = geometry.getAttribute('normal');
    const indexAttr = geometry.getIndex();

    const position = positionAttr?.array?.buffer
      ? (positionAttr.array.buffer as ArrayBuffer).slice(0)
      : new ArrayBuffer(0);
    const normal = normalAttr?.array?.buffer
      ? (normalAttr.array.buffer as ArrayBuffer).slice(0)
      : null;
    const index = indexAttr?.array?.buffer
      ? (indexAttr.array.buffer as ArrayBuffer).slice(0)
      : null;

    return { ok: true, position, normal, index };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'STL worker parse failed' };
  }
}

const workerSelf = self as any;

workerSelf.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const payload = event.data;
  if (!payload || payload.type !== 'parse-stl') {
    workerSelf.postMessage({ ok: false, error: 'Unsupported worker request' } satisfies WorkerFailure);
    return;
  }

  const result = parseStl(payload.bytes);
  if (!result.ok) {
    workerSelf.postMessage(result);
    return;
  }

  const transfer: ArrayBuffer[] = [result.position];
  if (result.normal) transfer.push(result.normal);
  if (result.index) transfer.push(result.index);
  workerSelf.postMessage(result, transfer);
};
