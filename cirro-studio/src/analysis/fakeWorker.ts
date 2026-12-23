import { handleRequest, type AnalysisMessage, type AnalysisRequest } from './ops';

// Stands in for a module Worker: runs the request with the worker's own handler on a
// later tick, passing data through structuredClone as postMessage would.
export class FakeWorker {
  static instances: FakeWorker[] = [];
  static respond = true;
  onmessage: ((event: MessageEvent<AnalysisMessage>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;

  constructor(readonly url: URL, readonly options: WorkerOptions) {
    FakeWorker.instances.push(this);
  }

  postMessage(data: AnalysisRequest, transfer: Transferable[]) {
    const received = structuredClone(data, { transfer });
    if (!FakeWorker.respond) return;
    setTimeout(() => handleRequest(received, (message, back) => {
      if (!this.terminated) this.onmessage?.({ data: structuredClone(message, { transfer: back }) } as MessageEvent<AnalysisMessage>);
    }));
  }

  terminate() {
    this.terminated = true;
  }
}
