import { createInterface, type Interface } from 'node:readline';
import { Writable } from 'node:stream';

/** The person ended the questions: Ctrl+C, Ctrl+D, or a signal to this command. */
export class Stopped extends Error {
  constructor() {
    super('No more input.');
  }
}

/** Questions in the terminal. A secret is typed without being shown. */
export class Prompt {
  /** Ctrl+C was pressed or a signal came, perhaps while nothing was being asked. */
  stopped = false;
  onStop?: () => void;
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
    this.rl.on('SIGINT', () => this.stop());
    this.lines = this.rl[Symbol.asyncIterator]();
  }

  say(text = ''): void {
    this.out.write(`${text}\n`);
  }

  async ask(question: string): Promise<string> {
    this.out.write(`${question} `);
    return this.line();
  }

  private async line(): Promise<string> {
    const next = this.stopped ? undefined : await this.lines.next();
    if (!next || next.done || this.stopped) throw new Stopped();
    return next.value.trim();
  }

  async secret(question: string): Promise<string> {
    this.out.write(`${question} `);
    this.muted = true;
    try {
      return await this.line();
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

  /** Ends the question now asked, and every later one. */
  stop(): void {
    this.stopped = true;
    this.rl.close();
    this.onStop?.();
  }

  close(): void {
    this.rl.close();
  }
}
