import { readFileSync, watchFile } from 'fs';
import { createGameRouter, EMPTY_CONFIG, GAME_PORT, type GameRouterConfig } from './gameRouter.js';
import { DEFAULT_QUERY_TIMEOUT_MS, queryMinecraft } from './queryRoutes.js';

// The program in the game router's container (gameRouter.ts):
//   serve <routes file>    route players, following the file as it changes
//   query <host> <port>    ask one server for its status, once, as JSON

const [mode, ...args] = process.argv.slice(2);

if (mode === 'serve') {
  let config: GameRouterConfig = EMPTY_CONFIG;
  const read = () => {
    try {
      config = JSON.parse(readFileSync(args[0], 'utf8')) as GameRouterConfig;
      console.log(`[games] ${Object.keys(config.local).length + Object.keys(config.remote).length} domain(s)`);
    } catch (err) {
      // Not written yet, or half written: what is there keeps working until the next change.
      console.warn(`[games] routes not read: ${(err as Error).message}`);
    }
  };
  read();
  watchFile(args[0], { interval: 1_000 }, read);
  createGameRouter(() => config).listen(GAME_PORT, () => console.log(`[games] listening on ${GAME_PORT}`));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
} else if (mode === 'query') {
  queryMinecraft(args[0], Number(args[1]), DEFAULT_QUERY_TIMEOUT_MS).then(
    ({ status, latencyMs }) => console.log(JSON.stringify({ status: 'online', protocol: 'minecraft', latencyMs, ...status })),
    (err: Error) => console.log(JSON.stringify({ status: 'offline', protocol: 'minecraft', error: err.message }))
  );
} else {
  console.error('usage: gameRouterMain serve <file> | query <host> <port>');
  process.exit(2);
}
