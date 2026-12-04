import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Ask } from '../controller/approval.js';

/** One line from the person at the terminal; null when the input ends or the person presses Ctrl+C at the question. */
export function terminalAsk(input: Readable, output: Writable): Ask {
  return (question) => {
    if (input.readableEnded || input.destroyed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const rl = createInterface({ input, output });
      let done = false;
      const finish = (answer: string | null) => {
        if (done) return;
        done = true;
        rl.close();
        resolve(answer);
      };
      rl.once('SIGINT', () => finish(null));
      rl.once('close', () => finish(null));
      rl.question(question, (answer) => finish(answer));
    });
  };
}
