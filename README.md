# Multi Subtitles

A Chrome extension that shows two or more subtitle languages at once, stacked over the video.
It's built for language learning, for example Italian on top and English below.

Works on **Netflix**, **YouTube** and most other sites that play video in a normal `<video>` element.

## Install

1. Download this repository (Code → Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the folder.
4. Pin the extension, then **reload any Netflix or YouTube tab that was already open**.

It also works in other Chromium browsers (Edge, Brave, Arc, Opera).

## Use

Start a video, click the extension icon and tick the languages you want.

- **↑ ↓** put the lines in order, top to bottom.
- The colour square changes a line's colour.
- **Look** changes the text size, the height of the lines and the background.
- **Hide the site's own subtitles** stops the same line from showing twice.
- **⬇** next to a language saves it as a subtitle file in your Downloads folder. Choose `.srt` or `.vtt` in the box beside the filter. The file is named after the video, for example `BoJack Horseman.it.srt`.
- **Subtitle file** loads your own `.srt` or `.vtt` file. It lasts until the page is reloaded.

Your choice is saved as language codes (for example `it`, `en`), so later episodes and videos show the same languages automatically.

## How it finds subtitles

| Site | How it works |
| --- | --- |
| Netflix | Reads the subtitle list in the player's data and downloads the WebVTT files. Netflix sends some languages only after you pick them once in its own subtitle menu. These are marked in the extension menu. |
| YouTube | Uses the video's captions, plus YouTube's automatic translation into any language. Turn on CC once per video so the extension can reuse that request. |
| Other sites | Uses `<track>` subtitles and any `.vtt` / `.srt` / `.ttml` file the player downloads. |

## Privacy

Everything runs in your browser. The extension sends nothing anywhere. It downloads subtitle files from the same servers the site's own player uses, and stores only your settings (languages, colours, sizes) in Chrome's sync storage.

## Limits

- Netflix and YouTube change their players from time to time, which can break the subtitle lookup. If Netflix shows no languages, the extension menu prints a short report line to include in an issue.
- Sites that put the bare `<video>` element into fullscreen (instead of the player around it) leave no room for an overlay, so the lines disappear in fullscreen there.
- Players that load subtitles in small streaming pieces (some HLS sites) aren't picked up. Load a file instead.

## Files

| File | Role |
| --- | --- |
| `page-hook.js` | Runs inside the page. Finds subtitle tracks (Netflix data, YouTube caption list, downloaded subtitle files) and downloads them. |
| `content.js` | Keeps the track list, parses WebVTT / SRT / TTML / YouTube json3 and draws the lines over the video. |
| `popup.*` | The extension menu. |
| `background.js` | Backup downloader for Netflix subtitle files. |

## License

MIT
