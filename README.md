# Scrollback for Claude Code

Re-read earlier parts of a Claude Code session while Claude is still working, without the chat jumping back to the bottom. Bookmark the exchanges you want to come back to.

Works with Claude Code sessions only. It reads the transcripts Claude Code saves on your machine.

![The Scrollback sidebar next to Claude Code: bookmarked exchanges at the top, the current session's prompts with Claude's replies underneath, and a spinner on the prompt Claude is working on](images/sessions.png)

## The Session view
Open **Scrollback** in the activity bar. The view has three groups.

**Bookmarks** (shown once you have any)
- Bookmarked exchanges from any session, newest first, with when you asked and how many replies. Expand one to see Claude's replies.
- Row buttons: the gold bookmark ribbon (click to remove the bookmark), open in a floating window.

**Current session**
- Each of your prompts is a row, with Claude's replies listed underneath as they arrive.
- Click the **bookmark ribbon** on a prompt (or right-click › Bookmark) to bookmark it. The ribbon and the person icon turn gold, and the exchange appears under Bookmarks at the top. Click the gold ribbon to remove it.
- The newest prompt shows a spinner and "working…" while Claude is busy, and the list scrolls to each new reply without taking focus from the chat.
- A session that runs over several days is split under day headings (Today, Yesterday, Thu 26 Nov); the newest day is open.
- It follows the newest session in your workspace. Use **Choose Session…** in the ⋯ menu to pin a different one, including sessions from other projects.
- Only this folder's sessions are listed. In a folder where you haven't used Claude Code yet, the view stays empty until you start a session.

**Earlier sessions** (folded by default)
- Your 20 most recently used sessions in this workspace, newest start time first. Expand one to see its prompts and replies, and bookmark from there too.
- Click the 👁 button on a session to hide it. **Show Hidden Sessions…** in the ⋯ menu brings it back. Hiding never deletes anything. Claude Code removes old transcripts itself after 30 days by default.

**Search Prompts** (🔍 in the title bar)
- Search every prompt in this workspace's sessions, plus bookmarks from other projects. It matches your prompt and the start of Claude's reply.
- Enter opens the exchange. The ribbon button on a result bookmarks it (gold = bookmarked).

![Search Prompts with "dark" typed: the matching prompt, the start of Claude's reply, and a gold bookmark ribbon](images/search.png)

**Reading an exchange**

![An exchange tab: your prompt and Claude's reply, with tool steps shown and links to the files Claude changed](images/exchange.png)

- Hover over a reply to read it in a popover.
- Click a prompt, bookmark or reply to open the exchange (your prompt and Claude's reply) in an editor tab. Clicking a reply scrolls to it. The tab updates live while Claude is still writing.
- **⧉ Open in Floating Window** moves the exchange into its own window (compact on VS Code 1.100+). Its **Keep on top** button pins the window above other windows; click it again to unpin, for example before taking a screenshot. To start every floating window pinned, turn on `scrollback.popOutAlwaysOnTop`.

  ![An exchange in a floating window over the code, pinned with the On top button](images/floating.png)

- **‹ Previous / Next ›** (or the ← → keys) move through the session's prompts in the same tab; "5 / 62" shows where you are.
- **Show tool steps** (in the CLAUDE box) shows the edits, commands and searches Claude ran; **Hide tool steps** hides them again. Hidden by default, and the choice is remembered. Click a file name in a tool step, or a file link in Claude's reply, to open that file beside the exchange (at the line it points to).
- **Save as Markdown** saves the exchange as a `.md` file you can read without VS Code (also on the right-click menu of prompts, bookmarks and replies). **Save Bookmarks as Markdown…** in the ⋯ menu saves all your bookmarks in one file. The save dialog starts in the last folder you used.
- In an exchange tab or floating window, the **Bookmark** button at the top of the page toggles its bookmark. So do the ribbon in the tab bar and **Ctrl+Alt+B** (Cmd+Alt+B on macOS), which only applies in exchange tabs, so VS Code's own shortcut keeps working elsewhere.

## Settings
- `scrollback.extraProjectFolders`: extra transcript folders. `~/.claude/projects` and `~/.claude-vscode/projects` are always searched.
- `scrollback.showToolCalls`: show one line per tool Claude used (edits, commands) in exchange tabs. The page's Show/Hide tool steps button sets this.
- `scrollback.live.followNewest`, `scrollback.live.newestFirst`, `scrollback.live.showToolCalls`: Current session behaviour.
- `scrollback.popOutCompact`, `scrollback.popOutAlwaysOnTop`: floating window behaviour.

## Colours
Each group has its own icon colour. To change one, add it to your settings.json:
```json
"workbench.colorCustomizations": {
  "scrollback.bookmarksColor": "#E8B13A",
  "scrollback.currentSessionColor": "#4FA3FF",
  "scrollback.earlierSessionsColor": "#B180D7",
  "scrollback.repliesColor": "#89D185"
}
```
Bookmarked prompts use the Bookmarks colour. The defaults are your theme's chart colours.

## Notes
- Read-only. The extension reads Claude Code's local transcript files and sends nothing anywhere.
- Bookmarks are saved across restarts and workspaces.
- The transcript format isn't an official API, so a Claude Code update could change it. If replies stop showing, that's the likely cause. Please [open an issue](https://github.com/the-devlab/scrollback-for-claude-code/issues).
- Not affiliated with or endorsed by Anthropic.

## Building from source
```
npm install
npm run package
```
Then install the `.vsix` with **Extensions › ⋯ › Install from VSIX…**.

## Support
If Scrollback saves you some scrolling, you can [sponsor its development](https://github.com/sponsors/the-devlab).

## More from The DevLab
- [Los Blancos Theme](https://marketplace.visualstudio.com/items?itemName=thedevlab.los-blancos-theme): a crisp white theme in blue, gold and red, with Navy and Blackout dark variants.
- [Red Devils Theme](https://marketplace.visualstudio.com/items?itemName=thedevlab.red-devils-theme): a bold theme in red, gold and black, with Light and Blackout variants.

## License
[MIT](LICENSE)
