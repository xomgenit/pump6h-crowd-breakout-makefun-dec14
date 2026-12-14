// Entry point: the grader runs `node main.ts`. Strategy lives in
// strategy.ts; the SDK shim in vendor/ is the kit's, byte for byte.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
