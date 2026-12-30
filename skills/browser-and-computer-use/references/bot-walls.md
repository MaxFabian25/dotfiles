# Pages behind a bot wall

When WebFetch, curl, or headless agent-browser gets a 403, a Cloudflare check, or another bot wall on a page you only read, outside the user's signed-in accounts, first try the routes that show nothing on the user's desktop: a web search limited to the site's domain to find each page's address, the site's `/llms.txt` or a `.md` version of the page, and an exact-URL Internet Archive copy at `https://web.archive.org/web/<year>/<url>`, which redirects to the nearest copy. Fetch it with curl's `--compressed`, because the archive can send it gzipped. A dated copy you saved, or an archive copy, answers whether a link is alive: `https://archive.org/wayback/available?url=<url>` returns the date and status of an archive copy, also for most pages that refuse curl and WebFetch.

For a journal article, `https://api.openalex.org/works/doi:DOI` and `https://api.crossref.org/works/DOI` often hold the title and the abstract.

When those give no current copy, read the page itself on macOS, Linux or WSL:

```bash
bun --no-env-file --config=/dev/null scripts/plain_page.mjs URL... [--out DIR]
```

It starts the agents' browser the ordinary way, with an empty profile that it deletes afterwards, so no page is told that a program controls it. The user allowed this on 24 December 2026 for reading signed-out pages. Keep to that: a page that needs a sign-in, a click or a form goes through the user's own browser or a session of yours. When it says that the Chrome on a folder did not stop, run `pkill -KILL -f 'user-data-dir=FOLDER'` with that folder. On exit 4 a page still refused. Leave it at that one try, and read the page in the user's own browser: in Ardia on the Mac and the laptop, as [user-browser.md](user-browser.md) says, then in Chrome, as [read-page.md](read-page.md) says. On the work PC, offer that first. On exit 6 a page did not load, showed no text or was still loading. Quote no text that the script calls incomplete; give that page a longer `--wait` first. Before you quote any page, check that the article itself is in the text. Some sites add it seconds after the menus, and text inside web components is left out. When it is missing, go on to the user's own browser in the same way. When that fails too, use an abstract or a summary, and name what stayed unread.

Public X posts and long articles need no browser: `curl -s https://api.fxtwitter.com/status/ID`. Check that `code` is 200. A long article's text is under `tweet.article.content.blocks`.
