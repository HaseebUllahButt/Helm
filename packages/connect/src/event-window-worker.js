// A large or unusual row can take longer to parse than a whole small log.
// Run the normal reader here so only the requested page crosses threads.
import { parentPort, workerData } from 'node:worker_threads';
import { EventLog } from './events.js';

const readers = new Map();
parentPort.on('message', ({ request, id, stamp, size, legacy, options, clean, stage }) => {
  if (clean) {
    // A failed read must not mark a log clean.
    try {
      const count = new EventLog(workerData.dir).prepareCompact(clean, stage);
      parentPort.postMessage({ request, result: { count } });
    } catch (error) {
      parentPort.postMessage({ request, result: { error: error.message, code: error.code } });
    }
    return;
  }
  try {
    let reader = readers.get(id);
    readers.delete(id);
    if (!reader || reader.stamp !== stamp || reader.legacy !== legacy) {
      const log = new EventLog(workerData.dir);
      log.legacyDelivery = () => legacy;
      reader = { log, stamp, size, legacy };
    }
    // Keep positions for paging back, without keeping a second full set
    // of open chats. A single large log can use the cache on its own.
    readers.set(id, reader);
    let bytes = 0;
    for (const entry of readers.values()) bytes += entry.size;
    for (const [key, entry] of readers) {
      if (key === id || (bytes <= 64 * 1024 * 1024 && readers.size <= 24)) break;
      readers.delete(key);
      bytes -= entry.size;
    }
    const result = reader.log.windowPage(id, options);
    parentPort.postMessage({ request, result });
  } catch {
    readers.delete(id);
    // The file may have changed. Let the caller check it again.
    parentPort.postMessage({ request, result: null });
  }
});
