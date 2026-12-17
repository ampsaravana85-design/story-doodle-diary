# Story doodle diary on Cloudflare

The story app with live play by room code: one child makes a room and reads out
the 6-character code, and a friend types it on their own device to join.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The app page |
| `src/worker.js` | The server part: makes rooms and passes lines between the two players |
| `wrangler.toml` | Cloudflare settings |

`public/index.html` is made from `../story-doodle-diary/index.html` by
`../story-doodle-diary/tools/make-cloudflare-page.mjs`. Change the app there,
then make this copy again, rather than editing this copy by hand.

## Put it online (no installing)

1. On github.com, make a new repository (for example `story-doodle-diary`) and tick **Add a README file**.
2. In the repository, press **Add file**, then **Upload files**. Drag in the
   `public` folder, the `src` folder and `wrangler.toml`, so the repository has
   `public/index.html`, `src/worker.js` and `wrangler.toml` at the top level.
   Press **Commit changes**.
3. On dash.cloudflare.com, open **Workers & Pages**, press **Create**, then
   **Import a repository**. Connect GitHub, pick the repository, leave the
   settings as they are and press **Deploy**.
4. When it finishes, open the `….workers.dev` link it shows.

To update the app later, upload the changed file to GitHub the same way;
Cloudflare puts the new version online by itself within a minute or two.

## How rooms work

- Codes use letters and numbers that are hard to mix up (no 0, O, 1, I or L).
- A room takes two players. A third person with the code is told the room is full.
- A page that reloads goes back into its room by itself.
- "Leave room" frees the seat, so someone else can join with the same code.
- A room and its story are deleted 24 hours after it was last used.

## What this version does not have

These came from claude.ai and are not on Cloudflare:

- Paatti uses her built-in story lines, not Claude.
- Read aloud is turned off.
- Characters and places are kept on each device, not shared.
