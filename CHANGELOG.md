# Changelog

## 0.7.1

- After you've opened 10 exchanges, Scrollback asks once whether you'd like to rate it. It never asks again, whatever you choose.
- Marketplace listing: more search keywords, and links to The DevLab's other extensions in the README.

## 0.7.0 — first public release

- **Sessions view** with three groups: Bookmarks, Current session (follows the newest session live, with a spinner while Claude is working) and Earlier sessions (your last 20 in this workspace).
- **Bookmarks** for any exchange, kept across restarts and workspaces.
- **Exchange tabs** with your prompt and Claude's reply, updating live. Step through a session with Previous / Next or the ← → keys.
- **Open in Floating Window**, with an optional Keep on top button.
- **Search Prompts** across this workspace's sessions and your bookmarks.
- **Save as Markdown** for one exchange or all bookmarks.
- Tool steps you can show or hide, with links to the files Claude edited. File links in Claude's replies open the file too, at the line they point to.
- Day headings for sessions that span several days.
- Hide earlier sessions you don't need (nothing is deleted).
- Icon colours you can change with `workbench.colorCustomizations`.
- Only the open folder's sessions are listed, never other projects' (Choose Session… can still open any project's session).
- Messages you send while Claude is still working are listed as prompts, like any other. Compaction summaries and background-task notices are not.
