import path from 'node:path';
import { summarizePayload } from '../aggregator.mjs';
import { writeFileAtomic } from '../state-store.mjs';

export function createFileDryRunSink({
  outputFile = null,
  outputDir = null,
  printPayload = false,
} = {}) {
  return {
    name: 'file-dryrun',
    async send(payload) {
      let writtenPath = null;
      if (outputFile) {
        writtenPath = path.resolve(outputFile);
      } else if (outputDir) {
        const stamp = new Date(payload.sent_at_ms || Date.now())
          .toISOString()
          .replace(/[:.]/g, '-');
        writtenPath = path.resolve(outputDir, `dryrun-${payload.device.device_id}-${stamp}.json`);
      }

      if (writtenPath) {
        writeFileAtomic(writtenPath, `${JSON.stringify(payload, null, 2)}\n`);
      }

      if (printPayload) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      }

      return {
        ok: true,
        dry_run: true,
        written_path: writtenPath,
        summary: summarizePayload(payload),
        payload,
      };
    },
  };
}
