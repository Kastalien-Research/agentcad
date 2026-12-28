import { randomUUID } from 'node:crypto';
import { linkSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

// A visible *.md must always be a complete record, including to readers
// which have no access to the writer lock. An append cannot replace an ID.
export function publishText(target: string, value: string, append = false): void {
  const tmp = target + '.' + randomUUID() + '.tmp';
  const mode = statSync(target, { throwIfNoEntry: false })?.mode;
  writeFileSync(tmp, value, { flag: 'wx', mode: mode === undefined ? undefined : mode & 0o777 });
  if (append) {
    try { linkSync(tmp, target); }
    finally { unlinkSync(tmp); }
  } else {
    try { renameSync(tmp, target); }
    catch (error) {
      unlinkSync(tmp);
      throw error;
    }
  }
}
