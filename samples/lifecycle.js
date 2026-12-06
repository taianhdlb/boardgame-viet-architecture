// A checkpoint handoff pauses gameplay and releases storage, but must not exit
// the old Render process before the platform sends SIGTERM after routing moves.
export function createServerLifecycle(runtime, {
  info = console.log, error = console.error,
  setExitCode = (code) => { process.exitCode = code; },
  forceExit = (code) => process.exit(code), shutdownMs = 9000, handoffDrainMs = 90_000
} = {}) {
  let handoffPromise;
  let shutdownPromise;
  let drainTimer;

  function handoff() {
    if (shutdownPromise) return shutdownPromise;
    if (!handoffPromise) handoffPromise = (async () => {
      info('Checkpoint handoff started; pausing gameplay.');
      runtime.metrics?.close();
      runtime.game?.prepareShutdown({ handoff: true });
      // Save before releasing the lease. The replacement can only restore once
      // it has acquired that lease, so both instances cannot write at once.
      await runtime.writer?.close();
      await runtime.store?.close();
      info('Checkpoint handoff complete; waiting for Render SIGTERM.');
      if (handoffDrainMs > 0 && !shutdownPromise) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          error('Checkpoint handoff drain expired without SIGTERM; exiting so the platform can restart.');
          setExitCode(1);
          void shutdown('handoff drain expired');
        }, handoffDrainMs);
        drainTimer.unref?.();
      }
    })();
    return handoffPromise;
  }

  function shutdown(reason = 'shutdown') {
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      info('Server shutdown started: ' + reason);
      runtime.metrics?.close();
      const exitTimer = setTimeout(() => {
        error('Server shutdown timed out; forcing exit with status 1.');
        forceExit(1);
      }, shutdownMs);
      exitTimer.unref?.();
      try {
        try {
          if (handoffPromise) await handoffPromise;
          else {
            runtime.game?.prepareShutdown();
            await runtime.writer?.close();
          }
        } catch (cause) {
          error('Final checkpoint failed:', cause.message);
          setExitCode(1);
        }
        try { await new Promise((resolve) => runtime.game ? runtime.game.io.close(resolve) : resolve()); }
        finally { await runtime.store?.close(); }
        info('Server shutdown complete.');
      } catch (cause) {
        error('Shutdown could not finish safely:', cause.message);
        setExitCode(1);
      } finally { clearTimeout(exitTimer); }
    })();
    return shutdownPromise;
  }
  return { handoff, shutdown };
}
