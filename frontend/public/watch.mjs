import { appendPage, observe, project } from './model.mjs';

export async function getJSON(path, signal) {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error('Hub read failed (' + response.status + ')');
  return response.json();
}

// One reader per selected workspace. Subscribe before taking the first
// snapshot, and reconcile again on open, reconnect and quiet intervals.
// A slow response never races a newer read or a different workspace.
export function watch(workspace, onData, onStatus) {
  const root = '/api/workspaces/' + encodeURIComponent(workspace.id);
  const controller = new AbortController();
  const { signal } = controller;
  const hints = new Map();
  const journal = [];
  let reconnect, scheduled, source;
  let reading = false;
  let dirty = false;
  let online = false;
  let hasSnapshot = false;
  let stale = false;
  let previous = '';
  let baseline;
  let history = workspace.journal ? 'Loading history' : 'Snapshot history';

  function status() {
    if (signal.aborted) return;
    onStatus(
      stale ? (hasSnapshot ? 'Stale' : 'Unavailable') : online && hasSnapshot ? 'Live' : 'Connecting',
      history,
    );
  }

  async function refresh() {
    if (signal.aborted) return;
    if (reading) {
      dirty = true;
      return;
    }
    reading = true;
    try {
      const snapshot = await getJSON(root + '/snapshot', signal);
      if (signal.aborted) return;
      if (
        snapshot.workspace?.id !== workspace.id ||
        !Array.isArray(snapshot.agents) ||
        !Array.isArray(snapshot.channels) ||
        !Array.isArray(snapshot.problems)
      )
        throw new Error('Invalid snapshot');
      const head = snapshot.coordination?.maxSequence;
      // Retried commands can broadcast old detections without rebroadcasting
      // their later acknowledgments. Only trust notices newer than the
      // snapshot at the start of this uninterrupted connection.
      if (Number.isSafeInteger(head) && (baseline === undefined || head < baseline)) {
        baseline = head;
        for (const [key, event] of hints) {
          if (event.sequence <= baseline) hints.delete(key);
        }
      }
      const withJournal = workspace.journal && Number.isSafeInteger(head) && head > 0;
      const current = JSON.stringify([snapshot, hints.size, [...hints.keys()].at(-1)]);
      stale = false;
      if (current === previous && (!withJournal || history === 'Event journal')) return;
      if (!hasSnapshot && withJournal) {
        onData(project(snapshot, null, hints.values()), snapshot, null, history);
        hasSnapshot = true;
        status();
      }
      let rows = null;
      if (withJournal) {
        try {
          if (head < journal.length) journal.length = 0;
          while (journal.length < head) {
            const page = await getJSON(root + '/journal?after=' + journal.length, signal);
            if (signal.aborted) return;
            // More events may have committed since the snapshot. Never let
            // future data leak into this particular revision.
            appendPage(journal, page.events.slice(0, head - journal.length), workspace.id);
          }
          rows = journal.slice();
          history = 'Event journal';
        } catch {
          if (signal.aborted) return;
          history = 'Journal unavailable';
        }
      } else {
        history = 'Snapshot history';
      }
      onData(project(snapshot, rows, hints.values()), snapshot, rows, history);
      hasSnapshot = true;
      previous = current;
    } catch (error) {
      if (signal.aborted) return;
      stale = true;
      console.warn('Workspace refresh failed', error.message);
    } finally {
      reading = false;
      status();
      if (dirty) {
        dirty = false;
        schedule();
      }
    }
  }

  function schedule() {
    if (signal.aborted || scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = null;
      refresh();
    }, 180);
  }

  function connect() {
    source = new EventSource(root + '/events');
    source.onopen = () => {
      online = true;
      status();
      schedule();
    };
    source.onmessage = (message) => {
      let event;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      if (baseline !== undefined && event?.data?.sequence <= baseline) return;
      if (event && observe(hints, event, workspace.id)) schedule();
    };
    source.onerror = () => {
      online = false;
      // Without a journal we cannot prove that a previously observed
      // impact is still pending. Rebuild from the next connection.
      hints.clear();
      baseline = undefined;
      status();
      // EventSource retries dropped streams itself, but HTTP failures
      // (e.g. a Hub that was down on first open) can close it permanently.
      if (source.readyState === EventSource.CLOSED) reconnect = setTimeout(connect, 5000);
    };
  }

  connect();
  refresh();
  const reconcile = setInterval(() => {
    if (!document.hidden) schedule();
  }, 30_000);
  document.addEventListener(
    'visibilitychange',
    () => {
      if (!document.hidden) schedule();
    },
    { signal },
  );
  return () => {
    controller.abort();
    source.close();
    clearTimeout(scheduled);
    clearTimeout(reconnect);
    clearInterval(reconcile);
  };
}
