# Writing a bridge

A bridge shows another tool's questions in the owner's Telegram chat and carries the answers back. The Claude Code and Codex hooks (`src/hooks/`), the MCP server (`src/mcp/`) and the Infinitary connection (`src/infinitary/`) are all built on the same interface, [`src/core/extension.ts`](../src/core/extension.ts). Use MCP instead if the tool can call MCP tools and you only need it to ask and send.

## Where it goes

Bridges are part of NudgeDeck's source, not plugins loaded at run time: add a folder `src/<name>/`, then add your extension to the list in `src/cli/service.ts`. If it needs the person's consent, offer it from `src/cli/setup.ts` or beside `offerInfinitary` in `src/cli/main.ts`, and only when the other tool is found on the computer.

The core never imports a bridge, and `npm run typecheck` fails if it does.

## The shape

```ts
import type { Extension } from '../core/extension.ts';

export function exampleBridge(): Extension {
  return {
    name: 'example',
    async start(host) {
      host.listen(async (event) => {
        if (event.kind === 'answer') {
          // Hand event.card.answer back to your tool, then mark it returned.
          host.returned(event.card.id);
        }
      });
      // A question from your tool becomes a card in the chat.
      host.ask({
        origin: { tool: 'Example', project: 'demo' },
        title: 'Ship it?',
        questions: [{ name: 'ship', label: 'Ship it?', kind: 'one', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], required: true }],
      }, { key: 'example:ship' });
      return { async stop() {} };
    },
  };
}
```

The card's fields are in [`src/core/model.ts`](../src/core/model.ts).

## What the host gives you

| Call | What it does |
| --- | --- |
| `ask`, `revise`, `close` | Put a card in the chat, replace it with a new version, or take its buttons away when it was answered elsewhere. A `key` keeps the same question from being sent twice. |
| `tell`, `sendFiles` | Send text or files that need no answer. `delivery` says whether they arrived. |
| `listen` | Receive answers and replies. With `{ messages: true }`, also messages that reply to nothing; only one bridge should take them. |
| `command` | Add a `/command` to the chat. |
| `route` | Serve an address on this computer for a tool that holds a key. |
| `state`, `save`, `atomic` | Keep your own state in NudgeDeck's database, committed with the cards. |

A bridge sees and changes only its own cards.

## Rules to keep

- **Events arrive at least once** and survive a restart, so handle a repeat without acting twice.
- **Only the owner is answered.** The core drops everyone else before a bridge hears anything; add no second way in.
- **Silence is not permission.** If nobody answers, or the service stops, the tool must fall back to its own prompt.
- **Card bodies are untrusted.** The core draws them with scripts off and no network or files; do not draw them yourself.
- **A bridge that acts with the owner's authority** sets `ownerSession` to the owner who agreed to it, so it does not follow the bot to someone else.
- **Keys and tokens** stay in private files and never reach a log or an error message.

Test a bridge against the stand-in Telegram in [`test/fake-telegram.ts`](../test/fake-telegram.ts), never a real bot.
