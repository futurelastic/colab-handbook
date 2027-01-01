// TEMPORARY (#882 oracle 10 measurement): remove before hand-off.
// Times the shipped node:test reporter without changing it. `load_ms` is the dynamic import of
// templates/test-report-node.mjs; `run_ms` is time inside the reporter's next() calls minus the
// time those calls spent waiting for the next event from node:test. Prints one stderr line:
//   test-report-timing load_ms=<ms> run_ms=<ms> sum_ms=<ms>

const loadStart = performance.now();
const { default: reporter } = await import('../templates/test-report-node.mjs');
const loadMs = performance.now() - loadStart;

function timedSource(source, wait) {
  const iterator =
    typeof source[Symbol.asyncIterator] === 'function'
      ? source[Symbol.asyncIterator]()
      : source[Symbol.iterator]();
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(...args) {
          const start = performance.now();
          try {
            const result = await iterator.next(...args);
            wait.total += performance.now() - start;
            return result;
          } catch (err) {
            wait.total += performance.now() - start;
            throw err;
          }
        },
        async return(...args) {
          if (typeof iterator.return !== 'function') return { value: undefined, done: true };
          return iterator.return(...args);
        },
        async throw(...args) {
          if (typeof iterator.throw !== 'function') throw args[0];
          return iterator.throw(...args);
        },
      };
    },
  };
}

export default async function* testReportTiming(source) {
  const wait = { total: 0 };
  const inner = reporter(timedSource(source, wait));
  let runMs = 0;
  try {
    while (true) {
      const waitBefore = wait.total;
      const start = performance.now();
      const step = await inner.next();
      const elapsed = performance.now() - start;
      const waited = wait.total - waitBefore;
      runMs += Math.max(0, elapsed - waited);
      if (step.done) break;
      if (step.value !== undefined) yield step.value;
    }
  } finally {
    const load = Number(loadMs.toFixed(1));
    const run = Number(runMs.toFixed(1));
    const sum = Number((loadMs + runMs).toFixed(1));
    process.stderr.write(`test-report-timing load_ms=${load} run_ms=${run} sum_ms=${sum}\n`);
  }
}
