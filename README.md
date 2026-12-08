<div align="center">

# t3+ for T3 Code

Pixel-art bots, profiles, a dithered glow and usage widgets for the T3 Code desktop app.

<img src="media/home.gif" alt="t3+ new-thread page: glow behind a glass composer, usage widgets, bots in the sidebar" width="100%">

[Install](#install) · [Glow](#glow-and-glass) · [Sidebar](#sidebar) · [Usage](#usage) · [Settings](#settings) · [Walkthrough](#walkthrough)

</div>

## Install

You need macOS, the T3 Code desktop app and Node 22.2+. Copy this to your coding agent (Claude Code, Codex or T3 Code itself):

```text
Install t3+ for T3 Code on this Mac:
1. git clone https://github.com/arjundgupta/t3plus ~/.t3plus
2. sh ~/.t3plus/build.sh   (needs Node 22.2 or newer)
3. Load it every time T3 Code starts:
   mkdir -p ~/Library/LaunchAgents && sed "s#__HOME__#$HOME#g" ~/.t3plus/launchd/com.t3plus.autostart.plist > ~/Library/LaunchAgents/com.t3plus.autostart.plist && (launchctl bootout gui/$(id -u)/com.t3plus.autostart 2>/dev/null; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.t3plus.autostart.plist)
4. With T3 Code open: node ~/.t3plus/t3plus.mjs on
   If it says T3 Code was started without its DevTools port: node ~/.t3plus/t3plus.mjs relaunch
```

Settings are in T3 Code under Settings → t3+.

- **Update:** t3+ tells you when a new version is out. Run `git -C ~/.t3plus pull && sh ~/.t3plus/build.sh && node ~/.t3plus/t3plus.mjs on`.
- **Turn off:** `node ~/.t3plus/t3plus.mjs off` (it loads again when T3 Code restarts)
- **Uninstall:** `launchctl bootout gui/$(id -u)/com.t3plus.autostart; rm ~/Library/LaunchAgents/com.t3plus.autostart.plist; node ~/.t3plus/t3plus.mjs off; rm -rf ~/.t3plus`, then quit and reopen T3 Code.

### How it loads

Older T3 Code versions let t3+ in through their debugger, which t3+ opens for a moment at each launch.

Newer T3 Code versions (0.1.14 and later) turned that off. There t3+ uses T3's DevTools port, which T3 opens only when it starts with it:

- When you open T3 Code normally, t3+ restarts it once right away with the port on. You see it close and reopen.
- If t3+ goes away while T3 keeps running, it comes back within 20 seconds, unless you turned it off. If you installed t3+ before 0.24.2, run step 3 again to get this.
- Like quitting, the restart stops what T3 is running: agent turns and terminals. So t3+ does not restart T3 while an agent works. Run `node ~/.t3plus/t3plus.mjs relaunch` when it is done.
- To turn the restart off, add `"relaunch": false` to `~/.t3plus/config.json` and run `node ~/.t3plus/t3plus.mjs relaunch` when you want t3+.
- `node ~/.t3plus/t3plus.mjs launch` opens T3 Code with the port when it is not running.
- While T3 Code runs with its DevTools port, any program on this Mac, under any user account, can connect to it on 127.0.0.1 and run code in T3's window: it can read what T3 shows and run commands as you through T3. The port closes when T3 Code quits. `off` does not close it.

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
- **Subagents:** small faces under the bot. Finished ones dim.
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

Under the new-thread composer: your Codex and Claude pools, a tokens-per-day heatmap and this month's spend. Hover for details.

<img src="media/widgets.gif" alt="Hovering the pool, usage and activity widgets" width="100%">

<table>
<tr>
<td width="260"><img src="media/details.png" alt="Thread details with the Claude pool and the thread's spend" width="260"></td>
<td>

Thread details show the provider's pool and what the thread has cost.

All data is read on your Mac, from T3's database, T3's local API and your Claude and Codex logs. The only network request t3+ makes is a daily check of this repo for a new release.

</td>
</tr>
</table>

## Settings

Everything is in Settings → t3+, with previews.

<img src="media/settings.png" alt="The t3+ section in T3 Code's settings: the Applying bar and the background preview" width="100%">

- **Per profile and device:** the bar at the top picks what you're changing. Use for all makes a setting the same everywhere again.
- **Changelog:** at the bottom. Click it to see what changed.

<img src="media/settings-features.png" alt="t3+ features in Settings: bot style, status colors with a preview, status badges, subagents" width="100%">

## Walkthrough

[![Watch the 50-second walkthrough](media/walkthrough-poster.png)](media/walkthrough.mp4)

## License

PolyForm Noncommercial 1.0.0. See [LICENSE](LICENSE).
