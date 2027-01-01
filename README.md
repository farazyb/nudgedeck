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

Setup offers a Claude Code plugin and a Codex approval hook when it finds those programs. The Claude Code plugin already connects MCP and includes a short skill. For Codex, or Claude Code without the plugin, use the commands below. `nudgedeck connect` prints them again.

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

An MCP question stays open for as long as it takes, across restarts. Asking the same thing again returns the same question, or its answer, instead of sending it again; change the wording to ask anew. `tell` and `send_file` say whether Telegram has confirmed the message, and give the reason when it will not be tried again.

A question with a default is optional unless it says otherwise, and a required question takes no default.

## Native questions and approvals

- **Claude Code:** Its multiple-choice questions and permission requests can appear in Telegram while its normal prompt remains usable. If you answer in Claude Code, NudgeDeck closes the Telegram card when it learns the prompt ended. For a long-running command approved on the computer, that can be as late as command completion. **Always allow** appears only for allow rules Claude Code suggests saving, and requires a second tap. NudgeDeck does not change permission modes. Specialized prompts such as leaving plan mode stay on the computer.
- **Codex:** In a new Codex session, open `/hooks` to review and trust the NudgeDeck hook. NudgeDeck starts in **here** mode: approvals appear only on the computer. Send `/away` in Telegram, or run `nudgedeck away`, to receive supported approvals in Telegram. Codex waits on the hook before offering its computer prompt. `/here` or `nudgedeck here` releases pending requests back to Codex without a decision. Codex's native questions cannot be answered through this hook; ask the agent to use the NudgeDeck MCP `ask` tool instead.

A native hook waits up to one hour. If it gets no answer, times out, or loses the service, NudgeDeck returns no decision; the tool's normal approval flow and policies apply. MCP questions have a separate, durable lifecycle. Native permission cards can include command arguments; keep secrets out of those arguments if you use the hooks.

| Tool | NudgeDeck MCP | Native prompts in NudgeDeck | What the upstream interface exposes |
| --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/hooks#permissionrequest) | Yes | Multiple-choice questions and permissions | `PermissionRequest` can supply question answers or a permission decision. |
| [Codex](https://developers.openai.com/codex/hooks#permissionrequest) | Yes | Supported approvals in away mode; not native questions | `PermissionRequest` can allow, deny, or leave the request to Codex. |
| [Cursor](https://cursor.com/docs/agent/hooks) | Yes | Not connected | Pre-execution hooks can intervene in shell and MCP calls. They do not provide a NudgeDeck channel for native questions. |
| [Gemini CLI](https://geminicli.com/docs/hooks/reference/) | Yes | Not connected | `BeforeTool` can intervene before tool execution. NudgeDeck does not answer Gemini CLI's own prompts. |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-reference) | Yes | Not connected | `permissionRequest` can approve or deny an existing permission request. NudgeDeck does not implement that hook or answer Copilot's own questions. |
| [OpenCode](https://opencode.ai/docs/server/) | Yes | Not connected | Its server API exposes permission replies. NudgeDeck does not connect to that API. |

An MCP connection can answer a question the tool chooses to ask, but it does not remotely start a turn in the tool.

## On the phone

- A question arrives as pictures with its buttons under each part. Tap to pick, write your own answer, then review what will be sent.
- A choice marked as dangerous asks you once more.
- Reply to a question to say something about it, with or without files. A tool that is waiting gets it at once, otherwise when it next collects, and can write back under the question.
- A replaced or closed question can no longer be answered.

## Voice messages

**Voice transcription is English only.** Speech in another language is not turned into text. Typed
messages and questions in any language work as before, Persian included.

On Linux and macOS (x64 or arm64), `nudgedeck setup` offers local transcription. It asks before
downloading the speech engine and model, about 2 GB. You do not need a separate Python or FFmpeg
installation, an account, or an API key. Run setup again to turn transcription off. Ordinary audio
files are still just files.

Send a Telegram voice message on its own for a connected tool that takes new messages, or reply to a
card or to a free-text answer prompt. NudgeDeck replies under your recording with **What I
understood** and passes on the full transcript as text. A free-text answer remains a draft until you
tap to send it. Voice never runs bot commands, selects choices, presses buttons, or approves anything.

Telegram receives the original message and the transcript shown in chat. Speech recognition happens
on your computer, not at an online speech provider. A successful transcript follows the same route as
your typed words. NudgeDeck keeps every recording in its private received-files folder. If speech is
off, fails, or produces no text, the bot tells you and handles the recording as an ordinary
attachment. If no tool takes new messages, nothing goes to a tool. No audio or transcript is used to
train a model by NudgeDeck.

The engine listens to what language each 30 seconds of speech sounds like:

- When all of it sounds like another language, no words are made up: the bot says which language it
  heard, and passes the recording on as a file.
- When only part of it does, the words are passed on with a warning at their top.
- A few words or a short passage of another language inside English speech may go unnoticed, and
  come out as wrong or invented English.

Read the transcript before you rely on it, especially names and technical terms. A long recording can
take several minutes, and Telegram's file size limits still apply.

## Optional: Infinitary

On Linux and macOS, setup offers this connection only if it finds `infinitary-axi` on your `PATH`. In Infinitary, turn on **Infinitary command** under **Settings → Integrations**. Start or restart NudgeDeck from your own terminal or with your login service, never from an Infinitary task. NudgeDeck does not read Infinitary’s private data or work around its owner-command refusal. The Windows version of Infinitary does not provide this launcher.

This switch gives programs you start the same authority as your Infinitary window. The optional bridge sends front cards, replies and files through Telegram. Leave it off if you do not want that content in a bot chat. The bridge is bound to the Telegram owner who enabled it. After replacing the bot or moving its owner, run setup again before using the bridge. If Infinitary is closed, declines a request or turns the switch off, NudgeDeck shows its explanation; MCP continues to work.

- Review and send a card’s own buttons from Telegram. If its offer changes, buttons on the earlier message stop working. An answer on the computer closes it in Telegram. Buttons that open a window or depend on card scripts or hidden inputs need Infinitary’s window. Finish notes there, including any words or files you want to send with Done.
- Reply to a card message to write to its thread. A plain message or file goes to the first mate. NudgeDeck adds and shows a note asking for finished files to be attached to a card. The first mate’s written answer replies to the Telegram message, even after a restart.
- Send `/tasks` for the board, or `/tasks ROUTE-7` with your own task key to open one task. Select a task and choose **Steer**, **Stop** or **Continue**. For **Steer**, add words or files in the instruction field first.
- A card attachment is downloaded in pieces and checked against its SHA-256 before NudgeDeck sends it as a Telegram document. To Infinitary, pictures are inline up to 5 MB each and 25 MB together; other inline files have a separate 25 MB budget. Files that do not fit inline travel by local reference, up to 1 GB each, subject to your Telegram bot’s receive limit.

`nudgedeck check-infinitary` is a read-only check for your own terminal. It checks command reachability, lists front cards, draws one, and verifies one card file if present. It does not configure NudgeDeck, answer a card, change a task, or contact Telegram. It prints a JSON report with no card text, file names, or digests and removes its temporary drawing and file copy. For a full result, have a front card with an attachment available when you run it.

The bridge uses the published [owner command](https://github.com/infinitary-labs/infinitary-apps/blob/main/docs/axi-commands.md#infinitary-from-your-terminal) and [contract](https://github.com/infinitary-labs/infinitary-apps/blob/main/docs/contract.json). A write that Infinitary did not confirm is never resent automatically. Check Infinitary before repeating it yourself.

## Files

Files go both ways as documents, unchanged. A Telegram bot can send files up to 50 MB and receive files up to 20 MB; you are told when one is too large. Files you send are saved in NudgeDeck's folder. If you connect Infinitary, the bridge reads their bytes to verify and relay them. NudgeDeck never runs or installs those files. Only voice messages are decoded, and only if you enable transcription.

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
| `nudgedeck away` or `here` | choose where Codex asks for approvals |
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

## Reproducing the voice benchmark

The benchmark downloads pinned public models, the [FLEURS Persian test split](https://huggingface.co/datasets/google/fleurs), and sample recordings from the [Perle Persian–English benchmark](https://huggingface.co/datasets/Perle-ai/ASR_Code_Switch). It requires consent to download several gigabytes and can take over an hour on CPU. Use an empty disposable directory, not your NudgeDeck configuration directory.

```sh
node --experimental-strip-types scripts/voice-benchmark.mjs /path/to/disposable-voice-lab
node --experimental-strip-types scripts/check-long-voice.mjs /path/to/disposable-voice-lab
```

The comparison uses identical CPU decoding settings for both models. It measures word error rate (insertions, deletions and substitutions divided by reference word count) on 100 distinct FLEURS Persian sentences and 20 mixed-language clips. The mixed-language check also measures edits to Latin words separately, so a transliteration into Persian does not count as an exact English term. The long-recording check sends one recording assembled from public test clips through the real service against a local Telegram stand-in and checks that the full decoder output reaches the message listener and appears in Telegram replies.

### Measured results

These runs used Linux on a four-core Intel Core i7-1065G7, with CPU int8 inference, faster-whisper 1.2.1, CTranslate2 4.9.5 and PyAV 16.1.0. Inference times exclude model loading and downloads.

| Model | Persian word error (100 clips) | Persian inference time (26:21 audio) | Mixed word error (20 clips) | Mixed Latin-word error |
| --- | ---: | ---: | ---: | ---: |
| Whisper large-v3-turbo | 20.1% (518 / 2,581) | 49:23 | 35.3% (115 / 326) | 68.9% (62 / 90) |
| Nava, Persian-tuned | 12.3% (317 / 2,581) | 30:39 | 37.1% (121 / 326) | 100% (90 / 90) |

Neither model reached 10% word error on Persian. Nava was better and faster on Persian alone; turbo was better at retaining English in mixed speech, though it still missed many Latin words. The Latin-word metric counts edits rather than distinct wrong terms, and includes transliteration as an error. These are sample results, not accuracy guarantees for dictation.

A separate test assembled 37 recorded sentences into one 10:12 Ogg voice message. With large-v3-turbo, the service passed all 974 decoded words to the message listener, checked that decoding reached the last sentence, and showed the transcript in two replies beneath the recording in the Telegram stand-in. This checks delivery, not the accuracy of all 974 words.

## License

[MIT](LICENSE)
