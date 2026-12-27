import { createInterface, type Interface } from 'node:readline';
import { Writable } from 'node:stream';

/** Questions in the terminal. A secret is typed without being shown. */
export class Prompt {
  private muted = false;
  private readonly lines: AsyncIterator<string>;
  private readonly rl: Interface;
  private readonly out: NodeJS.WritableStream;

  constructor(input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin, out: NodeJS.WritableStream = process.stdout) {
    this.out = out;
    const screen = new Writable({
      write: (chunk, _encoding, done) => {
        if (!this.muted) out.write(chunk);
        done();
      },
    });
    // No history: the up arrow would bring back a token typed unseen, and show it.
    this.rl = createInterface({ input, output: screen, terminal: input.isTTY === true, historySize: 0 });
    this.lines = this.rl[Symbol.asyncIterator]();
  }

  say(text = ''): void {
    this.out.write(`${text}\n`);
  }

  async ask(question: string): Promise<string> {
    this.out.write(`${question} `);
    const next = await this.lines.next();
    if (next.done) throw new Error('No more input.');
    return next.value.trim();
  }

  async secret(question: string): Promise<string> {
    this.out.write(`${question} `);
    this.muted = true;
    try {
      const next = await this.lines.next();
      if (next.done) throw new Error('No more input.');
      return next.value.trim();
    } finally {
      this.muted = false;
      this.out.write('\n');
    }
  }

  async yes(question: string, fallback: boolean): Promise<boolean> {
    for (;;) {
      const answer = (await this.ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'}`)).toLowerCase();
      if (!answer) return fallback;
      if (['y', 'yes'].includes(answer)) return true;
      if (['n', 'no'].includes(answer)) return false;
    }
  }

  close(): void {
    this.rl.close();
  }
}
