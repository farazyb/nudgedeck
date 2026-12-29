# Working on NudgeDeck

## Checks

`npm run check` is the gate: type checks, the build, then the tests. CI runs it on Linux and macOS, on the oldest Node the package accepts and on the current long-term one.

The tests need Chrome, Chromium, Edge or Brave installed, because the drawing tests use a real browser.

## Layout

- `src/core/` holds the service: Telegram, the owner, cards, files, drawing and the local address. It never imports `src/mcp/` or `src/cli/`; `tsconfig.core.json` fails the type check if it does.
- `src/core/extension.ts` is the one interface for hooks and bridges. Anything specific to one tool goes behind it.
- `src/mcp/` is the MCP server. `src/cli/` is setup, the commands and the running service.
- `test/` runs the real service against a local stand-in for the Telegram Bot API.

## Rules that must keep holding

- Only the owner is answered. An update from anyone else is dropped before it is processed.
- Card content is untrusted: it is drawn with scripts off, no network, no files and the browser sandbox on.
- The bot token and the keys stay in private files. They never reach a log, an error message or a test fixture.
- No tool can answer a question, or see another tool's questions.
- State is written before anything is sent, so a restart loses nothing and does not send twice.

## Tests

- Each test names the intent it guards. Assert what the code did, not what a stand-in was told to return.
- Never test against a real bot or a real account. Fixtures recorded from Telegram are scrubbed of names, ids, bot usernames and file ids.
