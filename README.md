# dsh-memory-footer

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) web plugin: shows a **per-turn memory-change badge** on the reply actions row — `▸ 记忆：+n -n` (+n green / -n red) — and expands to an official-edit-styled diff panel that spans the conversation area.

The "memory" watched is the harness memory directory (`$DSH_HOME/memory/*.md`, the `~/.dsh/memory/` notes). Every turn that writes those files gets a badge on the closing message; turns with no memory change render nothing.

## Features

- **Per-turn badge**: `▸ 记忆：+N -M` appended to the closing message's action row, next to the feedback button. `+N` = lines added, `-M` = lines removed across memory files that turn; colored with the theme's success/error tokens (dark-mode safe).
- **Expandable diff panel** (click the badge):
  - Opens **upward**, spanning the **full conversation-area width** and is **content-sized** (bottom-anchored, grows upward, capped at ~70% of the viewport height), left-aligned to the conversation column (measured via `[data-slot="conversation"]`, so it never collides with the app's own sidebars or the floating right panel).
  - Styled after the official `edit` tool's `DiffBlock`: code-block surface, monospace rows, bold file headers, `- ` / `+ ` prefixes, `└ +A -R · N 个文件` footer.
  - Scrollable body (vertical) with no soft-wrapping (horizontal scroll, like the official diff).
  - Follows the button on scroll/resize while open.
- **Zero-conflict slot**: registered into `conversation.chat.assistant-actions` (an additive list slot) — it coexists with the feedback button and is not shadowed by the produced-files row (`turnTail` chain) or the reply-usage token badge (`messageMeta` chain), both of which are single-winner chains.
- **Line-level LCS diff** computed on the host at every `agent/turn-stopping`; per-turn entries are journaled in memory keyed by `(sessionId, turn)`, and the client looks one up by closing `messageId`.

## Install

Prerelease / first-party API is stable on `0.1.0-rc.x`. The plugin peer-depends on `@deepseek-ai/cordis` and `react`, provided by the harness web shell.

From the checkout (local link, survives restarts):

```sh
# inside the plugin checkout
pnpm install
pnpm build

# from anywhere (absolute link: path — the CLI rejects bare ./ forms)
dsh plugin --profile web add link:C:/path/to/dsh-memory-footer
```

From GitHub (git dep — pnpm builds it via the `prepare` script):

```sh
dsh plugin --profile web add git+https://github.com/GammaChineYov/dsh-memory-footer.git
```

Then restart `dsh web` once. Remove with `dsh plugin --profile web remove dsh-memory-footer`.

## How it works

- **Host** (`src/index.ts`): snapshots `$DSH_HOME/memory/*.md` at activation; on `agent/turn-stopping` computes an LCS line diff against the snapshot, journals it under `(sessionId, turn)`, and advances the snapshot. A `session/event` listener maps `assistant/message` ids → turns. Serves `GET /memory-footer/diff-of-message?sessionId=..&messageId=..` (JSON).
- **Client** (`src/client/index.tsx`): the action badge fetches that route (with a short retry for the turn-close race), renders nothing when the diff is empty, and measures the conversation area for the popover.

## Limitations

- The journal is **in-process** (memory): after a host restart, badges for past turns no longer appear; new turns work immediately. (Journal persistence is a planned improvement.)
- The diff body caps at 80 changed lines per file / 20 files; totals stay exact.
- Text copy is Chinese (`记忆`, `个文件`); a locale pass can come later.

## License

MIT