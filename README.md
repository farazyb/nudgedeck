# NudgeDeck

Your AI agents send you text, files and questions in Telegram, and you answer from your phone.

```sh
npm install -g https://github.com/farazyb/nudgedeck/releases/download/v0.1.0/nudgedeck-0.1.0.tgz && nudgedeck setup
```

Linux or macOS, Node.js 22.13 or newer. [Details and troubleshooting](#install).

NudgeDeck is installed from its GitHub releases. It is not on npm: a package called `nudgedeck` in the npm registry is not from this project.

NudgeDeck is a small service on your own computer. A coding agent, or any tool that speaks [MCP](https://modelcontextprotocol.io), sends through a Telegram bot that only you own. There is no shared server and no account to create with us.

**Chats with Telegram bots are not end-to-end encrypted.** Telegram's servers can read what your tools send and what you answer. Do not send secrets through the bot.

Version 0.1.0 carries text and files. **Voice messages are not turned into text in this version.**

## Install

You need:

- Linux or macOS ([Windows is not supported](#windows))
- [Node.js](https://nodejs.org/en/download) 22.13 or newer, with npm. Check with `node --version`; the version in many Linux distributions is older.
- Telegram on your phone
- Chrome, Chromium, Edge or Brave, to draw questions as pictures. Without one, setup offers to download a small Chromium; without any, questions arrive as plain text with the same buttons. The downloaded one cannot start on some Linux systems that block its sandbox: then install Chrome, Chromium, Edge or Brave on the system and run `nudgedeck setup` again.

```sh
npm install -g https://github.com/farazyb/nudgedeck/releases/download/v0.1.0/nudgedeck-0.1.0.tgz
nudgedeck setup
```

If npm says permission denied (`EACCES`), do not use `sudo`. [Install Node.js with a version manager](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally), then run the command again.

## Set up

`nudgedeck setup` asks, in this order:

1. **Your bot's token.** In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and give the bot a name and a username ending in `bot`. Paste the token BotFather gives you. It is not shown as you type. Use a bot made for NudgeDeck only: Telegram lets one program listen to a bot.
2. **A one-time code.** Setup shows a code and a link. Open the link on your phone and tap **Start**, or send the code to your bot. The code works once, for ten minutes. From then on the bot obeys your account alone: anyone else gets no answer.
3. **Light or dark** cards. Press Enter to keep light.
4. **A browser download**, only if no installed browser can draw cards. Press Enter to accept it.
5. **Telegram's local Bot API server**, for [files over Telegram's limits](#large-files). Press Enter to skip it.
6. **Connections to your tools.** If it finds Claude Code, answer `y` to install the NudgeDeck plugin. If it finds Codex, answer `y` to install the approval hook when you use Codex. The commands setup then prints are for other tools; with the plugin installed, Claude Code needs none of them.
7. **Start at login.** Answer `y` and NudgeDeck runs now and every time you log in. Answer `n` and run `nudgedeck start` when you want it. If you started NudgeDeck by hand earlier, setup asks you to stop that one first, because it still has the old settings.

If setup ends before the last question, it says that NudgeDeck is not fully set up. Run `nudgedeck setup` again: it offers to keep your bot and asks the rest.

`nudgedeck status` shows the bot, its owner, how cards are drawn and whether the service is running.

### Try it

With the plugin installed, start a new Claude Code session in a folder and say:

> Use NudgeDeck to send me a short hello, and send me one file from this folder.

The message and the file arrive in your bot chat.

Claude Code decides whether to ask you first. In auto mode, its usual starting mode, it approves or blocks most actions itself, so no question reaches your phone. In manual mode (Shift+Tab switches modes) it asks on the computer and in Telegram, once to send the message and once to send the file; tap **Allow once** in either place. If auto mode blocks the send, switch to manual mode and ask again.

### Starting at login

On Linux this is a systemd user service (`nudgedeck`); see its log with `journalctl --user -u nudgedeck`. It starts when you log in. On a computer nobody logs in to, such as a server, also run `loginctl enable-linger`.

On macOS it is a LaunchAgent (`dev.nudgedeck`); its log is `service.log` in NudgeDeck's folder.

Change your mind with `nudgedeck autostart on` or `off`. The entry names the Node.js it was set up with, so after changing Node versions, run the [install commands](#install) again.

## Connect your tools

The Claude Code plugin already connects MCP and includes a short skill. For Codex, or Claude Code without the plugin:

```sh
claude mcp add --scope user nudgedeck -- nudgedeck mcp claude-code
codex mcp add nudgedeck -- nudgedeck mcp codex
```

For Cursor and other tools, add this to their MCP settings:

```json
{ "mcpServers": { "nudgedeck": { "command": "nudgedeck", "args": ["mcp", "cursor"] } } }
```

The name after `mcp` is what the chat shows under each message. A tool reads only the questions asked under its own name, so give each tool its own. `nudgedeck connect` prints these commands again.

A tool that connects by address instead of starting a command uses `nudgedeck connect <name>`, which writes that name's key to a private file and says where to send it. Prefer the command: while the service is stopped, another program on the computer could take the port and be sent the key.

| MCP tool    | What it does |
| ----------- | ------------ |
| `tell`      | Sends a message that needs no answer. |
| `send_file` | Sends files from the computer to your phone, unchanged and under their own names. |
| `ask`       | Puts a question on your phone and waits briefly. If you have not answered, the tool gets a question number and carries on. |
| `collect`   | Fetches the answer later, with any replies and files you sent. |

`tell` and `send_file` say whether Telegram has confirmed the message, and give the reason when it will not be tried again. A question stays open as long as it takes, across restarts. Asking the same thing again returns the same question, or its answer, instead of sending it again.

## What each tool can and cannot do

| Tool | Text, files and questions through MCP | Its own prompts in Telegram |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/hooks#permissionrequest) | Yes | Its multiple-choice questions and permission requests. Not specialized prompts, such as leaving plan mode. |
| [Codex](https://developers.openai.com/codex/hooks#permissionrequest) | Yes | Approval requests, only while you are `/away`. Not its own questions. |
| [Cursor](https://cursor.com/docs/agent/hooks) | Yes | No. Its hooks can allow or block commands; NudgeDeck does not connect them. |
| [Gemini CLI](https://geminicli.com/docs/hooks/reference/) | Yes | No. Its hooks can block a tool before it runs; NudgeDeck does not connect them. |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-reference) | Yes | No. Copilot CLI has a `permissionRequest` hook that can allow or deny; NudgeDeck does not connect it. |
| [OpenCode](https://opencode.ai/docs/server/) | Yes | No. Its server API takes replies to permission requests and questions; NudgeDeck does not connect to it. |

No MCP connection lets you start a turn in a tool or type into its session: a tool hears from you only through what it asked or sent.

### Claude Code

Its permission requests reach Telegram only when Claude Code asks you; in auto mode it rarely does. Its normal prompt stays usable. If you answer on the computer, NudgeDeck closes the Telegram card when it learns the prompt ended; for a long-running command approved on the computer, that can be as late as the command's end. **Always allow** appears only for allow rules Claude Code suggests saving. The card says in plain words what it would allow from then on and where that is saved, and the button asks a second tap. NudgeDeck does not change permission modes.

### Codex

In a new Codex session, open `/hooks` to review and trust the NudgeDeck hook. NudgeDeck starts in **here** mode: approvals appear only on the computer. Send `/away` in Telegram, or run `nudgedeck away`, to receive supported approvals in Telegram. Codex waits on the hook before offering its computer prompt; `/here` or `nudgedeck here` hands pending requests back without a decision. Codex's own questions cannot be answered through a hook: ask the agent to use the `ask` tool instead.

A hook waits up to one hour. With no answer, a timeout or a stopped service, NudgeDeck returns no decision and the tool's normal approval flow applies. Permission cards can include command arguments, so keep secrets out of them.

## On the phone

- A question arrives as pictures with its buttons under each part. Tap to pick, write your own answer, then review what will be sent.
- A choice marked as dangerous asks you once more.
- Reply to a question to say something about it, with or without files. A tool that is waiting gets it at once, otherwise when it next collects.
- A replaced or closed question can no longer be answered.

## Files

Files go as documents: unchanged, under their own names. Telegram lets a bot **send files up to 50 MB** and **receive files up to 20 MB**. A larger file is not sent; you are told its size and where it is. Files you send are saved in NudgeDeck's folder. NudgeDeck never opens, runs or installs a file.

### Large files

For larger files you can run Telegram's own [Bot API server](https://github.com/tdlib/telegram-bot-api#installation) beside NudgeDeck: build or install `telegram-bot-api` on your `PATH`, and create an application at [my.telegram.org](https://my.telegram.org) for its `api_id` and `api_hash`. Then stop NudgeDeck, run `nudgedeck local-api` (or `nudgedeck setup`), and start it again. It sends files up to 2,000 MB and removes the receiving limit.

NudgeDeck starts and stops the server, binds it to `127.0.0.1` only, and stores the two values in a private file. Do not use this on a computer shared with people you do not trust. It does not add end-to-end encryption.

- **Moving to it:** NudgeDeck checks the local server starts before logging the bot out of Telegram's cloud; if it cannot, it says why and stays on the cloud. Telegram does not guarantee delivery of messages still waiting across the move.
- **Moving back:** run `nudgedeck local-api`, say no, and start NudgeDeck once, keeping the executable and values until the bot is logged out locally. Telegram can refuse the cloud for ten minutes. Move back before replacing the token, disconnecting or uninstalling.
- **Disk space:** the server keeps its own copy of files while it runs, so allow room for two.

Moving a bot both ways was checked against real Telegram. A file larger than the cloud limits has only been sent to a stand-in.

## Update

```sh
nudgedeck update
```

It downloads the newest release from this project's GitHub, checks it against that release's checksums, installs it, updates the Claude Code plugin and restarts the service. If a copy you started by hand still runs, it asks you to stop that one. If you already have the newest version, it says so and changes nothing.

## Uninstall

```sh
nudgedeck uninstall
```

After you confirm, it removes the start-at-login entry, the Claude Code plugin and Codex hook, any `nudgedeck` MCP server added to those two, the token, settings, saved state, **the files you sent from your phone** (copy out what you want to keep first) and the command itself. It cannot remove entries you added to other tools, or delete your bot: do that in @BotFather. Claude Code keeps its own logs and conversation history.

## Commands

| Command | |
| --- | --- |
| `nudgedeck setup` | set up the bot, the look and your tools |
| `nudgedeck start` | run the service |
| `nudgedeck status` | what is set up and running |
| `nudgedeck away` or `here` | choose where Codex asks for approvals |
| `nudgedeck connect [name]` | how to connect your tools; with a name, by address |
| `nudgedeck theme light` or `dark` | how questions are drawn |
| `nudgedeck autostart on` or `off` | start at login |
| `nudgedeck local-api` | use the local Bot API server or not, while the service is stopped |
| `nudgedeck replace-token` | use a new bot token |
| `nudgedeck move-owner` | move the bot to another Telegram account |
| `nudgedeck disconnect` | forget the bot and its owner |
| `nudgedeck update` | install the newest version |
| `nudgedeck uninstall` | remove NudgeDeck and everything it saved |

## Privacy and safety

- **What leaves your computer:** the messages, questions and files your tools send go to Telegram, and your answers come back from it. NudgeDeck has no server of its own and collects nothing. GitHub, the npm registry (for the libraries NudgeDeck uses) and, if you accept the download, Google's browser download see an ordinary download.
- The token, keys and state are kept in one folder only your user account can read: `~/.config/nudgedeck` on Linux, `~/Library/Application Support/nudgedeck` on macOS. `NUDGEDECK_HOME` moves it. Programs running under your own account can read it.
- The local address listens on your computer only and needs the key of a tool. Web pages in a browser are refused.
- What a tool puts in a question is drawn with scripts off and no access to the network or your files.
- Only you are answered. Messages, button presses and files from anyone else are dropped before they are processed.
- The port, `47821` unless you change it, is in `config.json` in that folder.

## Windows

NudgeDeck does not run on Windows: its commands talk to the service over a Unix socket, and it has no Windows start-up entry. Running it inside WSL with a tool that also runs there is ordinary Linux, but has not been tried.

## Optional: Infinitary

If you also use [Infinitary](https://github.com/infinitary-labs/infinitary-apps), setup offers this connection on Linux and macOS when it finds `infinitary-axi` on your `PATH`; otherwise you never see it. In Infinitary, turn on **Infinitary command** under **Settings → Integrations**. Start or restart NudgeDeck from your own terminal or with your login service, never from an Infinitary task. NudgeDeck does not read Infinitary’s private data or work around its refusal of that command to its own agents. The Windows version of Infinitary does not provide the command.

This switch gives programs you start the same authority as your Infinitary window. The bridge sends front cards, replies and files through Telegram; leave it off if you do not want that content in a bot chat. It is bound to the Telegram owner who enabled it: after replacing the bot or moving its owner, run setup again. If Infinitary is closed, declines a request or the switch is off, NudgeDeck shows its explanation, and MCP keeps working.

- Review and send a card’s own buttons from Telegram. An answer on the computer closes it in Telegram. Buttons that open a window or depend on card scripts or hidden inputs need Infinitary’s window.
- Reply to a card message to write to its thread. A plain message or file goes to the first mate, with a note asking for finished files to be attached to a card.
- `/tasks` shows the board; select a task to **Steer**, **Stop** or **Continue** it.
- Pictures go to Infinitary inline up to 5 MB each and 25 MB together, other files up to 25 MB together, larger ones by local reference up to 1 GB each, within your bot's receive limit. A card attachment is checked against its SHA-256 before it is sent to you.

`nudgedeck check-infinitary` is a read-only check for your own terminal: it reaches the command, lists front cards, draws one and verifies one attachment. It changes nothing, contacts nothing in Telegram, and prints no card text or file names. The bridge uses the published [owner command](https://github.com/infinitary-labs/infinitary-apps/blob/main/docs/axi-commands.md#infinitary-from-your-terminal) and [contract](https://github.com/infinitary-labs/infinitary-apps/blob/main/docs/contract.json).

## Writing another bridge

A bridge shows another tool's questions in your chat and carries your answers back. [docs/bridges.md](docs/bridges.md) explains the interface.

## Checksums

Every [release](https://github.com/farazyb/nudgedeck/releases) carries the package and a `SHA256SUMS` file. To check a download before installing it:

```sh
sha256sum -c SHA256SUMS        # macOS: shasum -a 256 -c SHA256SUMS
npm install -g ./nudgedeck-0.1.0.tgz
```

`nudgedeck update` makes the same check by itself.

## Not yet tried

Version 0.1.0 has automated tests on Linux and macOS, and a smaller set of checks on a real phone. These have **not** been tried for real:

- Codex with a signed-in account and real Telegram.
- With a signed-in Claude Code: its questions, refusing a request, **Always allow**, the installed plugin and auto mode.
- A file over 50 MB through real Telegram.
- Moving the bot to another Telegram account.
- The Infinitary bridge's answers, thread replies and file transfers against a real Infinitary.
- A restart of a real computer: the automated tests restart a Linux container and reload the macOS login service.

## Known limit

If the connection drops after Telegram has taken a message but before it says so, NudgeDeck cannot tell and sends that message again.

## Development

```sh
npm install
npm run check
```

See [AGENTS.md](AGENTS.md) and [docs/releasing.md](docs/releasing.md).

## License

[MIT](LICENSE)
