/** An authenticated connection, scoped by the launcher to a single session.
 * Never derive this port from a workspace name or a Code Mode argument. */
export interface MemoryPort {
  operations: ReadonlyArray<{ name: string; description: string; mutation: boolean }>;
  call(name: string, params: Record<string, unknown>): unknown;
}

export function memoryCatalog(port: MemoryPort) {
  return Object.fromEntries(port.operations.map(({ name, description }) => [
    name, { title: name, category: "memory", description, sdkMethod: "tb.memory." + name },
  ]));
}

export function memoryBridge(port: MemoryPort) {
  let written = false;
  let other = false;
  const operations = Object.fromEntries(port.operations.map(({ name, mutation }) => [
    name,
    async (params: Record<string, unknown> = {}) => {
      if (mutation) {
        if (written || other) throw new Error("Use one memory mutation in its own invocation.");
        written = true;
      }
      return port.call(name, params);
    },
  ]));
  return {
    operations,
    otherDispatch() {
      if (written) throw new Error("Keep memory mutations separate from the Hub and thought store.");
      other = true;
    },
  };
}
