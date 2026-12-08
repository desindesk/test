import { scanDirectoryBounded } from './scanner.js';

/**
 * Isolated utility-process entrypoint (Electron utilityProcess.fork / Node child process).
 * Accepts bounded scan requests via process IPC without sharing event loop with Electron main/renderer.
 */
interface WorkerScanMessage {
  readonly requestId: string;
  readonly rootPath: string;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
}

const send = (payload: unknown): void => {
  const parentPort = (process as unknown as { parentPort?: { postMessage(msg: unknown): void } })
    .parentPort;
  if (parentPort) {
    parentPort.postMessage(payload);
  } else if (typeof process.send === 'function') {
    process.send(payload);
  }
};

const handleMessage = async (msg: WorkerScanMessage): Promise<void> => {
  try {
    const result = await scanDirectoryBounded({
      rootPath: msg.rootPath,
      ...(msg.maxDepth !== undefined ? { maxDepth: msg.maxDepth } : {}),
      ...(msg.maxEntries !== undefined ? { maxEntries: msg.maxEntries } : {}),
    });
    send({ requestId: msg.requestId, ok: true, result });
  } catch (err) {
    send({
      requestId: msg.requestId,
      ok: false,
      error: err instanceof Error ? err.message : 'Scan utility error',
    });
  }
};

const parentPort = (
  process as unknown as {
    parentPort?: { on(ev: 'message', listener: (ev: { data: WorkerScanMessage }) => void): void };
  }
).parentPort;

if (parentPort) {
  parentPort.on('message', (ev) => {
    void handleMessage(ev.data);
  });
} else {
  process.on('message', (msg: WorkerScanMessage) => {
    void handleMessage(msg);
  });
}
