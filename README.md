<div align="center">

# t3+ for T3 Code

Pixel-art bots, profiles, a dithered glow and usage widgets for the T3 Code desktop app.

<img src="media/home.gif" alt="t3+ new-thread page: glow behind a glass composer, usage widgets, bots in the sidebar" width="100%">

[Install](#install) · [Glow](#glow-and-glass) · [Sidebar](#sidebar) · [Usage](#usage) · [Subagents](#subagent-chats) · [Progress](#progress) · [Job queue](#job-queue) · [Settings](#settings) · [Walkthrough](#walkthrough)

</div>

## Install

You need macOS, the T3 Code desktop app and Node 22.13+ on the 22.x line or Node 24+. Copy this to your coding agent (Claude Code, Codex or T3 Code itself):

```text
Install t3+ for T3 Code on this Mac:
1. git clone https://github.com/arjundgupta/t3plus ~/.t3plus
2. sh ~/.t3plus/build.sh   (use Node 22.13+ on 22.x or Node 24+)
3. Load it every time T3 Code starts, and start its service:
   mkdir -p ~/Library/LaunchAgents && for job in autostart service; do sed "s#__HOME__#$HOME#g" ~/.t3plus/launchd/com.t3plus.$job.plist > ~/Library/LaunchAgents/com.t3plus.$job.plist && (launchctl bootout gui/$(id -u)/com.t3plus.$job 2>/dev/null; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.t3plus.$job.plist); done
4. node ~/.t3plus/t3plus.mjs setup
   It says what else to do, if anything.
```

Settings are in T3 Code under Settings → t3+.

- **Update:** t3+ tells you when a new version is out. Run `git -C ~/.t3plus pull && sh ~/.t3plus/build.sh && node ~/.t3plus/t3plus.mjs on`. Coming from 0.24 or older on T3 Code 0.1.16-nightly.20261208.5927 or newer? Run steps 3 and 4 of the install again.
- **Turn off:** `node ~/.t3plus/t3plus.mjs off` (it loads again when T3 Code restarts)
- **Uninstall:** on T3 Code 0.1.16-nightly.20261208.5927 and newer, first choose View → Restore Bundled Frontend in T3 Code. Then run `node ~/.t3plus/t3plus.mjs off; for job in autostart service; do launchctl bootout gui/$(id -u)/com.t3plus.$job; rm ~/Library/LaunchAgents/com.t3plus.$job.plist; done; rm -rf ~/.t3plus`, and quit and reopen T3 Code.

### How it loads

It depends on your T3 Code version:

- **0.1.13 and older:** t3+ gets in through T3's debugger, which it opens for a moment at each launch.
- **0.1.16-nightly.20261208.5927 and newer:** T3 shows t3+'s copy of its own page, chosen in View → Use Custom Frontend… (`setup` does this). A small script in that page connects to t3+'s service, a background process on 127.0.0.1, which loads t3+ into the page. Only T3's page and t3+'s own commands get in: each needs a token kept in `~/.t3plus/state`. When T3 Code updates, t3+ builds its copy again and T3 reloads into it. If the app is replaced while T3 Code is still open, t3+ waits until T3 Code starts again. T3 is never restarted. t3+ keeps one copy, so with two T3 apps open at once (say two channels), it follows the newest one.
- **0.1.14 up to, but not including, 0.1.16-nightly.20261208.5927:** these can't load t3+. Update T3 Code.

**T3 Code closes right after it opens?** You have t3+ 0.23 or older with a newer T3 Code. Run `git -C ~/.t3plus pull && sh ~/.t3plus/build.sh`, then open T3 Code.

## Glow and glass

A dithered glow sits behind a glass composer. It uses your T3 theme color, or any color you pick.

<img src="media/glow-colors.gif" alt="The glow cycling through accent colors" width="100%">

Three pixel looks, plus a smooth one:

| Bayer | Grain | Spectrum |
|:---:|:---:|:---:|
| <img src="media/look-bayer.png" alt="Bayer look"> | <img src="media/look-grain.png" alt="Grain look"> | <img src="media/look-spectrum.png" alt="Spectrum look"> |

Or use your own image:

<img src="media/image-mode.png" alt="Image background behind the new-thread page" width="100%">

## Sidebar

<table>
<tr>
<th width="33%">Bots</th>
<th width="33%">Profiles</th>
<th width="33%">Status view</th>
</tr>
<tr valign="top">
<td><img src="media/sidebar-bots.gif" alt="Bots in the sidebar: animated faces, latest messages and a subagent strip" width="100%"></td>
<td><img src="media/profiles.gif" alt="Swiping between two profiles: the list slides and the sky changes color" width="100%"></td>
<td><img src="media/status.gif" alt="The Status view: threads grouped by status, with bots in status colors, sliding between profiles" width="100%"></td>
</tr>
<tr valign="top">
<td>

Every thread is a pixel-art bot with a face, a name and its latest message.

- **Moods:** eyes closed when idle, animated while working.
- **Subagents** appear as small faces under the bot while the group is active. Finished ones dim.
- **Status badges:** a tile on each face. Off by default.
- **Looks:** pick a shape and color per bot.

</td>
<td>

Dots at the bottom of the sidebar. Each profile has its own projects and open thread.

- **Switch:** swipe with two fingers, click a dot, or press Ctrl+Shift+1–9.
- **Move a project:** drag it onto a dot, or right-click it.
- **Edit:** right-click a dot to rename it or set its icon and colors.

</td>
<td>

The button next to the dots groups threads into Needs you, Working, Done and Idle.

- **Complete:** shows threads T3's list hides, like approvals and failed runs.
- **Status colors:** orange needs you, red failed, yellow working, green done, blue idle. Off by default.
- **Swipe:** switches profiles here too.

</td>
</tr>
</table>

Five styles for bots you haven't customized:

| Classic | Sports | Space | Fruit | Blobs |
|:---:|:---:|:---:|:---:|:---:|
| <img src="media/style-classic.png" width="150" alt="Classic bots"> | <img src="media/style-sports.png" width="150" alt="Sports bots"> | <img src="media/style-space.png" width="150" alt="Space bots"> | <img src="media/style-fruit.png" width="150" alt="Fruit bots"> | <img src="media/style-blobs.gif" width="150" alt="Blobs bots, gently animated"> |

Blobs are always moving. They look around, blink and breathe.

## Usage

Choose individual cards in **Settings → t3+ → Widgets**. Drag a card in the preview or drag its heading on the home page to reorder it. The **Usage widgets** switch hides the whole grid and keeps your choices.

Alongside weekly pools, activity and usage, [five more cards](https://github.com/arjundgupta/t3plus/pull/2) show Claude’s five-hour limit, forecasts at your current pace, chats that need attention, your activity streak and your four busiest projects over seven days. Select a chat to open it or a day to see its usage. Limit cards appear when T3 reports the relevant data.

When accounts reset at different times, the forecast uses each account's pace up to the next reset. It waits for ten minutes of use before estimating a new window. With a usage chart enabled, t3+ also updates the local history after activity in a visible chat.

<img src="media/widgets.gif" alt="Hovering the pool, usage and activity widgets" width="100%">

<table>
<tr>
<td width="260"><img src="media/details.png" alt="Thread details with the Claude pool and the thread's spend" width="260"></td>
<td>

Thread details show your provider's pool and the estimated cost of the chat. t3+ uses T3's local database and API, Claude and Codex logs on this Mac, and model rates. Estimates can differ from your bill.

**Next update** · Open **Est. spend** to see separate totals for the chat and its subagents, including nested agents and cached input. Click the token count for exact numbers. **Partial** means some usage or pricing is missing.

t3+ checks this repo daily for a new release.

</td>
</tr>
</table>

## Progress

Turn on **Settings → t3+ → Progress above the composer** to follow subagents and commands above the message box. In v0.27.0, subagents appear after 20 seconds.

### Subagent chats

**Preview of the next update** · In **Settings → t3+ → Subagent view**, choose how each run starts. You can set a different view for each profile or device.

**Compact** is the default. Each agent gets a name, timer and progress bar.

<img src="media/subagents-compact.png" alt="Compact view with a name, timer and progress bar for each of four subagents" width="100%">

- Hover or focus a name to preview its latest activity. Click to open the linked chat.
- **⌘-click** or use the split button to open it beside the parent chat. On builds without split support, it opens in the main pane.
- Use **Parent chat** to return, or the arrows to move between agents.

**List** puts approvals and questions first. Click the chevron or **+N more** in Compact to expand just the current run.

<img src="media/subagents-expanded.png" alt="Activity list with an approval request first, two running subagents and one finished subagent" width="100%">

Finished agents stay available until you dismiss the group or start another run. Some chats are read-only. Agents without a linked thread show status only.

**Off** hides subagents above the message box and keeps command progress visible.

### Command progress

The strip also shows tasks reported with `t3p` and queue commands attached to this chat. Completed commands disappear after four seconds. Failures stay until dismissed.

<img src="media/progress.png" alt="The progress strip above the composer: iOS release dry run, step 4 of 6, Archive" width="100%">

Agents can report work with `~/.t3plus/t3p/t3p`. To use the short command, run `mkdir -p ~/.local/bin && ln -s ~/.t3plus/t3p/t3p ~/.local/bin/t3p` if that directory is on your PATH.

- `t3p run <id> --title "Release dry run" --steps steps.json -- ./release.sh` runs a command and follows it, through a pseudo-terminal so tools still draw their bars. It moves to a step when a line matches that step's pattern (`[{ "name": "Archive", "expectSec": 720, "match": "ARCHIVE" }]`) or on a `::t3p step Archive` line, and reads the command's own `62%` or `[34/120]`. It passes through the exit code. The pseudo-terminal combines stdout and stderr. Add `--no-pty` before `--` to keep them separate.
- `t3p start`, `step`, `set`, `done` and `fail` report by hand, `t3p follow` reads a log file and `t3p watch` polls a status command.
- Outside a T3 thread it reports nothing, so a script that uses it still runs anywhere.
- For agents that prefer tools, `t3p/mcp-server.mjs` is an MCP server with `progress_start`, `progress_update` and `progress_finish`.

Ask your agent to use `t3p` for long builds or test runs. Each report lives in `~/.t3plus/progress`. Keep secrets out of titles, steps and failure messages.

## Job queue

Turn on **Job queue** in Settings → t3+ on a Mac using the custom frontend. It starts off and applies to all profiles on this Mac. First use builds a power monitor with Apple's command line tools.

- Open **Job queue** in the sidebar to add a prompt, choose a project, set priorities and dependencies, or limit how many jobs can run. Right-click a thread to manage its next run.
- **Plugged in only** lets the queue interrupt a managed turn when you unplug. On power or after a sleep interruption, the agent may receive a follow-up to continue in the same thread. It still needs you for approvals and questions.
- Pausing stops new starts. Commands run as your user and can continue with T3 closed. Finish or cancel active jobs and switch the queue off in Settings before removing t3+. Profiles only and screenshot mode hide the queue controls without cancelling jobs.
- Run `~/.t3plus/inject/queue/t3q --help` for command jobs. For example, `t3q run --ac --title Tests -- npm test` queues the tests in the current directory. Adding `--owner "$T3CODE_THREAD_ID"` inside T3 shows progress there and sends the thread a completion message that can start another turn. Job records and logs live under T3's home directory in `queue/`.
- Work stays local by default. A second Mac is optional and requires t3+ and passwordless SSH. Pair it under Policy. A waiting job assigned to a specific Mac keeps that destination if you change the pairing. To send it elsewhere, choose the new host on the job. Remote jobs can send prompts, arguments and explicitly selected files to that Mac. Use a trusted machine and keep secrets out of jobs.

Thanks to the contributors behind the [queue](https://github.com/arjundgupta/t3plus/pull/7), [progress strip](https://github.com/arjundgupta/t3plus/pull/4) and [sidebar title fix](https://github.com/arjundgupta/t3plus/pull/6).

## Settings

Everything is in Settings → t3+, with previews.

<img src="media/settings.png" alt="The t3+ section in T3 Code's settings: the Applying bar and the background preview" width="100%">

- **Per profile and device:** the bar at the top picks what you're changing. Use for all makes a setting the same everywhere again.
- **Profiles only:** turns off everything else. Your other choices come back when you turn it off.
- **Bot colors:** a color picked for a bot goes on its project's icon in T3 too.
- **Settled search:** a search under Settled in the sidebar finds any settled thread, by title, project or what was said.
- Use **Subagents** for the faces in the sidebar. The next update adds [Subagent view](#subagent-chats) for the strip above the composer.
- **Changelog:** at the bottom. Click it to see what changed.

<img src="media/settings-features.png" alt="t3+ features in Settings: bot style, status colors with a preview, status badges, subagents" width="100%">

## Walkthrough

[![Watch the 50-second walkthrough](media/walkthrough-poster.png)](media/walkthrough.mp4)

## License

PolyForm Noncommercial 1.0.0. See [LICENSE](LICENSE).
