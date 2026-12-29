import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it.each([0, 256, 1024])('recovers every targeted impact over real MCP with 24 listeners after %i unrelated 2 KiB messages', async (history) => {
  const port = new URL(process.env.CELLD_IT_HUB_URL!).port;
  await mkdir(process.env.CELLD_IT_EVIDENCE_DIR!, { recursive: true });
  const evidence = join(process.env.CELLD_IT_EVIDENCE_DIR!, 'handoff-load-' + history + '.json');
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['scripts/check-handoff-load.mjs', port, String(history)], {
      timeout: 150_000,
    });
    await writeFile(evidence, stdout);
    expect(JSON.parse(stdout)).toMatchObject({
      counts: { cold: 24, completeListeners: 24, deliveries: 40, acknowledged: 40, messagesWritten: history },
      failures: [],
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'stdout' in error) {
      await writeFile(evidence, String(error.stdout));
      console.error(error.stdout);
    }
    throw error;
  }
}, 180_000);
