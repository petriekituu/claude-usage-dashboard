# Claude Usage Dashboard

A dashboard that runs on your own computer and shows how you use Claude. You can see usage by project, by chat topic and by where you used it (Claude Code in the terminal, desktop app or IDE, and claude.ai or desktop app chats). It also suggests ways to use fewer tokens and get better results.

Everything stays on your computer. The app only listens on `localhost`, and your data is stored in a local SQLite file.

## Start it (Windows)

1. Install [Node.js](https://nodejs.org) 22.13 or newer (the LTS download is fine).
2. Download or clone this repo.
3. Double-click `start.bat`. The first run installs two small packages. Your browser then opens at <http://localhost:4317>.

From a terminal instead: `npm install`, then `npm start`.

## Where the numbers come from

| Source | How it gets in | How exact |
|---|---|---|
| **Claude Code** (terminal, desktop app, VS Code, web) | Read automatically from `%USERPROFILE%\.claude\projects` at start and every 5 minutes | Exact token counts per reply, from Claude Code's own logs |
| **claude.ai chats and desktop app chats** | Export from claude.ai (**Settings → Privacy → Export data**), then choose the ZIP on the **Import & settings** tab | **Estimated** from message length (about 4 characters per token). The export has no token counts |
| **Plan limits** (optional) | Turn on in **Import & settings** | The same 5-hour and weekly percentages as Claude Code's `/usage`. Uses an undocumented endpoint that may change |

**Keep your history:** Claude Code deletes its logs after 30 days by default. This app copies every reply into its own database, so history keeps building as long as the app runs now and then. To keep Claude Code's own logs longer as well, add `"cleanupPeriodDays": 365` to `%USERPROFILE%\.claude\settings.json`.

**About "cost":** on a Pro or Max plan you pay a flat fee. The dollar amounts here show what the same tokens would cost on the pay-as-you-go API. They let you compare projects, models and habits, but they aren't money you spent. Prices are in `src/pricing.js`. To override them without editing code, create a `pricing.json` in the app folder, for example `[{"match": "claude-opus-5-5", "input": 4, "output": 20}]`.

## What you can do

- Show usage in **$ (API-equivalent)** or as **% of your plan limit** (Pro, Max 5x or Max 20x). Anthropic doesn't publish limits as token counts, so the app learns your limit's size. While plan limits are on, it reads your weekly percentage every 10 minutes and compares it with what you used in that same window. For example, 40% used for $20 of usage means the limit is about $50. You can also type in your own figure. Chat usage in those windows counts only as far as your latest import covers it, so import a fresh export now and then for a better estimate.
- Switch the time range: **day, week, month, 3 months or year**. Each view is compared with the period before it.
- Filter by **Claude Code project**, by **chat group**, or by a **single chat**. When you pick a group, a second menu lets you view the whole group or one chat in it.
- **Chat groups:** on first import, chats about similar topics are grouped automatically (for example, all your eBay reselling chats). Grouping runs on your computer by comparing chat titles and opening messages. On the **Chat groups** tab you can rename, merge and delete groups, create your own, and drag chats between groups. Your changes are kept when you import a newer export. New chats that look like an existing group appear as suggestions for you to accept or reject.
- **Tools:** for every tool Claude Code used in the range (Read, Bash, Edit, Grep, each MCP server and so on), you see how many calls it made and how many tokens its output added to the conversation. MCP tools are grouped by server. Output size is estimated at about 4 characters per token. This is usually the first place to look when you want to know why you used so many tokens.
- **Live limits:** shows how much of your 5-hour window and weekly limit you've used, how fast you're using it up (% per hour), and when you'll hit the limit at that pace. If you won't hit it, it shows where you'll be when the limit resets. The pace comes from the plan-limit readings over the last hour (5-hour window) or day (weekly). Until there are enough readings, it is worked out from your recent usage and the limit size the app has learned. Updates every minute while the dashboard is open.
- **Tips** based on your own numbers: cache hit rate, sessions with very large contexts, heavy use of the biggest models for routine work, very long chats, and topics you keep returning to.

## Other commands

```
npm run import -- C:\path\to\export.zip   # import an export from the command line
npm test                                  # run the tests
node test/fixtures/sample.js sample-data  # make made-up sample data to try things out
```

The database lives at `%LOCALAPPDATA%\claude-usage-dashboard\usage.db`. Set `CUD_DB` to use another path, or `PORT` to change the port.
