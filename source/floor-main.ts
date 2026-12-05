import { RequestDispatcher } from './backend/web-dispatch.ts';
import { connectToNoc, loadNocConfig } from './noc-connection.ts';

async function main() {
  const config = await loadNocConfig();
  const dispatcher = new RequestDispatcher();
  let stopping = false;
  let disconnect: (() => void) | undefined;
  function stop() {
    stopping = true;
    disconnect?.();
    void dispatcher.stop().catch(() => { process.exitCode = 1; });
  }
  await dispatcher.start();
  try {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    dispatcher.resumeQueue();
    disconnect = connectToNoc(config, () => ({ enabled: !stopping && dispatcher.enabled(),
      busy: dispatcher.busy(), halted: dispatcher.halted() }));
    console.log('refAInery FLOOR: coordinator started in headless mode');
  } catch (error) {
    await dispatcher.stop();
    throw error;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'FLOOR startup failed.');
  process.exitCode = 1;
});
