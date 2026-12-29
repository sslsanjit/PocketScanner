# Pocket scanner

Scan paper with a phone and save it as PDF, JPEG or PNG. All processing happens on the device. There is no server, no tracking and no upload.

## Put it online

1. Create a new **public** repository on GitHub, for example `scanner`.
2. Choose **Add file > Upload files**, drag in everything from this folder, and commit.
3. Open **Settings > Pages**. Under **Build and deployment**, choose **Deploy from a branch**, then `main` and `/ (root)`, and save.
4. After a minute or two the app is at `https://YOUR-NAME.github.io/scanner/`.

## Install it on an iPhone

Open the link in Safari, tap **Share**, then **Add to Home Screen**. Open it once with internet, and it works offline after that.

## Change it

Change `VERSION` in `sw.js` every time you edit a file. Otherwise phones keep showing the old copy.

| File | What it does |
|---|---|
| `index.html` | Layout and styles |
| `app.js` | Buttons, pages, cropping and saving |
| `imaging.js` | Straightening, scan filters, PDF and zip |
| `scanic.js`, `model.js` | Edge detection library and its model |
| `sw.js`, `manifest.webmanifest` | Offline use and Home Screen icon |

Licences for the included packages are in `THIRD-PARTY-LICENSES.txt`.
