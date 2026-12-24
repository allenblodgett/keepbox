# Example extension: Word count

Every extension point in one small extension (CLOUD-55, see `docs/extensions.md`):

- **Open with → Word count** for `.txt`, `.md` and `.csv` files (`view.html`)
- **Count words** in the item menu, for one or more files (`action.html`)
- a **Stats** tab in the details sidebar, for files and folders (`panel.html`)

Try it locally:

```sh
cp ../../../apps/web/public/extensions/sdk/v1.js sdk-v1.js
python3 -m http.server 5174
```

Then in Keepbox: Administration → Extensions → Add an extension →
`http://127.0.0.1:5174/manifest.json`, with “It’s on my own network” ticked.
