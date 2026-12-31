# NudgeDeck

Your AI tools ask, you answer from your phone.

NudgeDeck is a small service on your own computer. A coding agent or any other tool that speaks [MCP](https://modelcontextprotocol.io) can ask you a question; it arrives in Telegram through a bot that only you own, and your answer goes back to the tool that asked. There is no shared server and no account to create with us.

**Chats with Telegram bots are not end-to-end encrypted.** Telegram's servers can read what your tools ask and what you answer. Do not send secrets through the bot.

## What you need

- Linux or macOS
- Node.js 22.13 or newer
- Telegram on your phone
- Chrome, Chromium, Edge or Brave, to draw questions as pictures. Without one, setup offers to download a small Chromium; without any, questions arrive as plain text with the same buttons.

## Install

NudgeDeck is not published to npm yet. From a copy of this repository:

```sh
npm install
npm install -g .
nudgedeck setup
```

Setup asks you to make a bot with [@BotFather](https://t.me/BotFather), takes the token without showing it, and gives you a one-time code to send to your bot. The code works once, for ten minutes. From then on the bot obeys your account alone: anyone else gets no answer.

Use a bot made for NudgeDeck only. Telegram lets one program listen to a bot.

## Connect your tools

Setup prints these, and `nudgedeck connect` prints them again.

```sh
claude mcp add --scope user nudgedeck -- nudgedeck mcp claude-code
codex mcp add nudgedeck -- nudgedeck mcp codex
```

For Cursor and other tools, add this to their MCP settings:

```json
{ "mcpServers": { "nudgedeck": { "command": "nudgedeck", "args": ["mcp", "cursor"] } } }
```

The name after `mcp` is what the chat shows under each message. A tool reads only the questions asked under its own name, so give each tool its own.

A tool that connects by address instead of starting a command uses `nudgedeck connect <name>`, which writes that name's key to a private file and says where to send it. Prefer the command: while the service is stopped, another program on the computer could take the port and be sent the key.

| Tool        | What it does |
| ----------- | ------------ |
| `ask`       | Puts a question on your phone and waits briefly. If you have not answered, the tool gets a question number and carries on. |
| `collect`   | Fetches the answer later, with any replies and files you sent. |
| `tell`      | Sends a message that needs no answer. |
| `send_file` | Sends files from the computer to your phone, unchanged and under their own names. |

A question stays open for as long as it takes, across restarts. Asking the same thing again returns the same question, or its answer, instead of sending it again; change the wording to ask anew. `tell` and `send_file` say whether Telegram has confirmed the message, and give the reason when it will not be tried again.

A question with a default is optional unless it says otherwise, and a required question takes no default.

## On the phone

- A question arrives as pictures with its buttons under each part. Tap to pick, write your own answer, then review what will be sent.
- A choice marked as dangerous asks you once more.
- Reply to a question to say something about it, with or without files. A tool that is waiting gets it at once, otherwise when it next collects, and can write back under the question.
- A replaced or closed question can no longer be answered.

## Files

Files go both ways as documents, unchanged. A Telegram bot can send files up to 50 MB and receive files up to 20 MB; you are told when one is too large. Files you send are saved in NudgeDeck's folder and are never opened by it.

### Optional local Telegram Bot API server

The default is Telegram’s cloud Bot API. For larger files, install Telegram’s official
[`telegram-bot-api`](https://github.com/tdlib/telegram-bot-api#installation) executable on your `PATH`.
In [Telegram’s API development tools](https://my.telegram.org), create an application to get its
`api_id` and `api_hash`. These are separate from the BotFather token. `nudgedeck setup` or
`nudgedeck local-api` asks for them without echoing them and stores them in a private file.
If needed, set `localApiBinary` in `config.json` to the executable’s absolute path.

Stop NudgeDeck before changing the option, then start it again. NudgeDeck starts and stops the
server, binds it only to `127.0.0.1`, and uses a private working folder. Do not expose the port
or use this option on a computer shared with people you do not trust. Telegram still handles
messages and files; this does not add end-to-end encryption.

- **Cloud to local:** NudgeDeck checks that the local listener starts before logging the bot out
  of Telegram’s cloud. If it cannot start before the move, NudgeDeck explains why and uses the
  cloud limits. Wait for any incoming messages you need before switching; Telegram does not
  guarantee delivery of pending updates across a Bot API move.
- **Local to cloud:** turn the option off with `nudgedeck local-api` and restart. Keep the executable
  and credentials until NudgeDeck logs the bot out locally. Telegram can refuse cloud requests for
  ten minutes after the cloud logout; queued work waits through a Telegram rate limit. If the
  local server cannot start after a move, restore it first. NudgeDeck will not poll both endpoints.
  Move back to the cloud before replacing the bot token or disconnecting.
- **Transfers:** local mode sends documents up to 2,000 MB and removes the cloud download limit.
  NudgeDeck streams files without loading them into memory and records their size and SHA-256 hash
  while staging or receiving them, and checks advertised incoming sizes. The file stays under its document name. Oversized outgoing
  files stay at their original path; oversized incoming cloud files stay in the chat.
- **Disk space:** NudgeDeck removes temporary transfer files after use and keeps completed
  downloads handed to tools. While it runs, the official server can keep another copy. NudgeDeck
  clears that cache when the server stops and keeps its database. Plan enough space for both copies.

Migration in both directions was verified against real Telegram. Large file transfers were
verified with a loopback Bot API stand-in, not against real Telegram.

## Commands

| Command | |
| --- | --- |
| `nudgedeck setup` | set up the bot, the look and your tools |
| `nudgedeck start` | run the service |
| `nudgedeck status` | what is set up and running |
| `nudgedeck connect [name]` | how to connect your tools; with a name, by address |
| `nudgedeck theme light` or `dark` | how questions are drawn |
| `nudgedeck autostart on` or `off` | start at login |
| `nudgedeck local-api` | choose the local Bot API mode while the service is stopped |
| `nudgedeck replace-token` | use a new bot token |
| `nudgedeck move-owner` | move the bot to another Telegram account |
| `nudgedeck disconnect` | forget the bot and its owner |
| `nudgedeck update` | install the newest published version; refused until there is one |

## Privacy and safety

- The token, keys and state are kept in one folder only your user account can read: `~/.config/nudgedeck` on Linux, `~/Library/Application Support/nudgedeck` on macOS. `NUDGEDECK_HOME` moves it.
- The local address listens on your computer only and needs the key of a tool. Web pages in a browser are refused. NudgeDeck's own commands use a socket in its private folder instead.
- What a tool puts in a question is drawn with scripts off and no access to the network or your files.
- The port, `47821` unless you change it, is in `config.json` in that folder.

## Known limit

If the connection drops after Telegram has taken a message but before it says so, NudgeDeck cannot tell and sends that message again.

## Development

```sh
npm install
npm run check
```

See [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
