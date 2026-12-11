# Multi Subtitles

A Chrome extension that shows two or more subtitle languages at once, stacked over the video.
It's built for language learning, for example Italian on top and English below.
It can also save single subtitle lines as audio clips, to listen to again or to study in Anki.

Works on **Netflix**, **YouTube** and most other sites that play video in a normal `<video>` element.

## Install

1. Download this repository (Code → Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the folder.
4. Pin the extension, then **reload any Netflix or YouTube tab that was already open**.

It also works in other Chromium browsers (Edge, Brave, Arc, Opera).

## Use

Start a video, click the extension icon and tick the languages you want.

- **↑ ↓** put the lines in order, top to bottom. Put the language you're learning first.
- **Translation: Show / Peek / Hide** sets how the lines after the first are shown. **Peek** blurs them: hold **Shift**, or move the pointer onto a line, to read it. A new line comes blurred again. The menu counts how often you peeked in this video. **Hide** shows only the first line. In both, the translation still goes into clips and Auto-pick. **⌥T** (Alt+T) on the video switches between the three. See [the research](#the-method-and-the-research-behind-it) for why peeking beats reading both lines.
- The colour square changes a line's colour.
- **Look** changes the text size, the height of the lines and the background.
- **Hide the site's own subtitles** stops the same line from showing twice.
- **⬇** next to a language saves it as a subtitle file in your Downloads folder. Choose `.srt` or `.vtt` in the box beside the filter. The file is named after the video, for example `BoJack Horseman.it.srt`.
- **Subtitle file** loads your own `.srt` or `.vtt` file. It lasts until the page is reloaded.

Your choice is saved as language codes (for example `it`, `en`), so later episodes and videos show the same languages automatically.

## Audio clips

Save the sound of a subtitle line together with its text, then listen to it again or turn it into an Anki card.

1. On a video, open the extension menu and click **Record this tab** (or press **⌥S** / **Alt+S**). The tab's sound is kept for the last 2 minutes, in memory only. Chrome shows that the tab is being shared, and the extension icon shows **REC**.
2. After a line you like, press **⌥S** again (or click **Save line**). The line on screen, or the last one if none is showing, is saved with a little extra sound before and after. If the line is still playing, it waits until the line ends. A message on the video confirms each clip.
3. Click **Clips…** in the menu to open the clips page.

### Pick lines from the whole episode

Click **Phrases…** in the menu to open a panel beside the video with every subtitle line of the episode, and its translation. The line that is playing is highlighted.

- **Click** a line to select it. **Shift-click** another to select every line in between (or use ↑ ↓, with Shift to extend).
- **Start − / +** and **End − / +** move the start or end by 0.1 s, if a word is cut off or a neighbouring line creeps in.
- **▶ Preview** plays exactly what will be saved.
- **Save clip** saves the selection as one clip (Enter does the same). With several lines selected, **Save each line** makes one clip per line instead.
- **▶** next to a line, or a double-click, plays the video from there. Lines already saved have a ✓.

If the lines played in the last 2 minutes, the clip is cut from the recording straight away. Otherwise the video jumps to them, plays them once to record them, and returns to where you were (paused again if it was paused). Up to 100 seconds of lines can be saved in one go. Recording has to be on: click **● Record** in the panel, **Record this tab** in the menu, or press ⌥S.

### Let Claude pick the phrases (Auto-pick)

In the Phrases panel, **✨ Auto-pick** asks Claude to read the whole episode's subtitles and choose the phrases most worth learning: natural, reusable expressions a little above your level, each with a short study note. It favours words and expressions that come back several times in the episode: the extension counts them and sends the counts with the lines, because words you meet again stick better. Episode prep and the Claude Code skills use the same counts.

1. Paste your Anthropic API key on the clips page under **Claude (Auto-pick)**. Get one at [console.anthropic.com](https://console.anthropic.com/settings/keys). A run on a full episode costs roughly $0.10–0.30.
2. In the Phrases panel, click **✨ Auto-pick**, choose your **Level** and how many **Phrases**, and optionally a **Focus** (for example "passato prossimo" or "slang").
3. Click **Pick phrases**. Claude's choices appear with the reason and a note, and are highlighted in the list. Untick any you don't want.
4. Click **Save picked clips**. The extension replays and records them (in as few jumps as possible), and with **Send to Anki** ticked adds them as cards. The note goes into the card's *Notes* field.

Only the subtitle text is sent to Claude (model `claude-sonnet-5-5`), never the sound. The key stays in this browser's extension storage and goes only to `api.anthropic.com`. If Claude declines a request for safety reasons, the API retries it on a fallback model in the same call.

### Let Claude Code pick and save phrases (with your Claude subscription)

Claude Code can do Auto-pick's job without an API key, and save the clips by itself:

1. On the clips page, tick **Allow Claude Code to pick and save phrases**.
2. Start the episode and press **⌥S** once, so the tab is being recorded.
3. In Claude Code, in this repository, type `/pick-phrases` (for example `/pick-phrases A2 10 passato prossimo`), or just ask it to pick phrases from the episode.

Claude Code reads the lines through `bridge/multisub_bridge.py`, a small helper that listens on `127.0.0.1:8767` only while the command runs. It chooses the phrases, then the extension replays and records them and adds them to Anki. The extension only checks that address while a tab is being recorded and the box is ticked.

The first language in **Showing** gives the sentence; the other languages give the translation.
If the line didn't play through without pausing or skipping, the video jumps back, replays it to record it, and returns.

On the clips page you can:

- **Play all**, with repeats, a pause between clips, shuffle and loop. Space starts and stops. **Hide text** blurs the words until you click them, for listening practice.
- **✎ Dictation**: each clip plays, you type what you heard and press Enter. Every word is marked right, nearly right (accent, apostrophe or a small slip) or missed, with the full sentence, translation and note below. Capitals and punctuation don't count, and a note under the box says so.
  - **Long lines in pieces** (on at first): a line with more than about 3.5 s of speech plays one piece at a time, in pieces of about even length (1.2 to 3.2 s), cut at a comma or full stop when there is one, else at a quiet moment. The subtitle text steers the cut away from double consonants (the *tt* of *tutto*), whose short silence sounds like a pause; when a cut may still fall inside a word, the pieces overlap so that word is heard whole in both. Type the piece, press Enter for the next one; after the last piece Enter checks. The wave shows the pieces: click one to hear it again. **▶ Whole** plays the whole line.
  - **Only the gaps** (easier): the sentence is shown with about a third of the words missing, and you type only those (Enter moves to the next gap; while pieces are still to come, Enter plays the next piece and Tab moves between gaps).
  - **Show the translation** while you listen. Under **⚙ Options**: **Ignore accents** (a missing accent or apostrophe counts as right), **Weakest first** (never-done clips, then your lowest scores), **Play on start** off / once / twice. These stay as you set them.
  - The buttons show their keys: ▶ (⌥P, the piece you are on), 0.75× (⌥L), 0.5×, **↺ 2 s** (⌥A: the last 2 seconds again), 💡 Hint (⌥H). Clicking them leaves the cursor where you type.
  - **The wave**: click to play from there, or drag over a part to hear it on a loop (a click stops it).
  - **💡 Hint** (⌥H): the first press shows the first letter of each word, each further press gives the next word you don't have yet. Hints are counted; in gap mode a word given by a hint scores nothing.
  - Buttons for every accented letter of the language (Italian: à è é ì ò ù), so they don't give away which ones are coming, plus any other accented letter in your clips.
  - After checking: click any word of the sentence to hear that part again (the spot is estimated from where the word sits in the sentence). **↻ Try again** (⌥R) on the same clip, or Next (Enter). The score line also says how many times you listened and how many hints you used, and the top of the page shows your average so far in this round.
  - At the end: your average, the words you missed most (small words such as *di, che, gli, ci* apart from the others: fast speech nearly swallows them), and the hardest clips with a ▶ button and **Practise these again**. Your best score shows on each clip.
- **🎙 Shadowing**: press Enter, hear the clip, then after the beep say it the same way. You see both sound shapes on one time scale and hear the original and then yourself; the page says whether you were much slower or faster. Needs the microphone (Chrome asks once); recordings stay in the page and are not saved. Choose the microphone at the top; its level bar should move when you speak. If it stays flat (for example the MacBook lid is closed, which turns its microphone off), the page says so while you are still recording.
  - **Check my words** (optional): Chrome's speech recognition writes down what you said and marks each word of the sentence as recognised or missed, like a dictation you speak. It uses the system's default microphone, and Chrome sends the sound to Google for this, so it is off until you tick it. The recognizer makes mistakes too.
  - **Results card** after each try, at the top: **Words** (with Check my words), **Speed** (how much longer or shorter your speech took, silence before and after left out) and **Melody**, in green, orange or red. Under it, what to change: where you paused or slowed down, with the words that are probably there (for example "You paused 0.7 s near “ma finisco”, where the speaker goes straight on"). Those spots are shaded on both waves. The words are estimated from the timing, so they are shown as "near".
  - **Melody**: the pitch of your voice and the speaker's, each measured from its own middle, with octave slips and clicks cleaned out. Your line is lined up with the speaker's syllable by syllable, so a longer pause doesn't shift everything after it. The Melody score counts how close the lines are and whether they rise and fall together.
  - **Click a wave** to play it from there; **drag over a part** to play it on a loop (click to stop). A yellow line shows where the sound is.
  - The buttons stay in a bar at the bottom of the window, with their keys: ⌥P original, ⌥L slower, Enter repeat, ⌥M you, ⌥B both, ⌥T trim, ← / → previous / next.
  - At the end: your average word and melody scores and the clips to say again (fewer than 80% of words, or a melody under 50%). Each clip shows its best scores.
  - **✂ Trim** (⌥T): cut a breath, noise or a neighbour's words off the start or end of the clip right there. Drag the edges (← / → nudge the last one), check with ▶ First / Last 1.5 s, or use **Fit to the speech**. Save replaces the clip's sound and updates its Anki card; the first recorded sound is kept, so **Restore the original sound** brings it back. Trimming only shortens a clip: a word that was cut off when saving has to be saved again from the video.
- Both use the clips shown (pick a video or search first), in order or shuffled.
- **→ Anki** adds a clip as a card: the front plays the line, the back shows the sentence and translation. **Send new ones to Anki** does every clip shown.
- **Save to Downloads** puts the sound files and `clips.tsv` (audio, sentence, translation, source) in `Downloads/Multi Subtitles clips`.
- **Timing**: add more sound around each line, or shift it if every clip starts early or late.

Clips are 24 kHz mono WAV files (about 50 KB per second), which plays everywhere, including AnkiMobile.

### Anki setup

1. In Anki, install the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on (Tools → Add-ons → Get Add-ons, code `2055492159`) and restart Anki.
2. On the clips page, click **Test connection**. Anki asks once whether to allow Multi Subtitles: click Yes.
3. Choose the deck, and tick **Send each new clip to Anki** if you want cards made as you save.

The extension creates a note type called *Multi Subtitles Clip* (fields Sentence, Translation, Audio, Source, Notes) and tags notes `multi-subtitles`. If another program already uses port 8765, set `webBindPort` in AnkiConnect's config (Tools → Add-ons → AnkiConnect → Config) to another port, such as 8766, and enter `http://127.0.0.1:8766` as the address. If the saved address doesn't answer as AnkiConnect, the extension also tries ports 8765 and 8766 and keeps the one that works.

### Keep clips private

Clips are recordings of the show's sound. Keep them for your own study and don't share them or upload them anywhere. Some sites may not allow recording their sound at all: if a clip comes out silent, the message on the video says so.

## The method, and the research behind it

The extension combines a few study methods that language-learning research has tested. In short:

| Part | What the research found |
| --- | --- |
| Watching shows in the language | Learners pick up new words just from watching a full TV episode. Words that come up often are learned more, and so are words by learners who already know more (Peters & Webb, 2018). Watching gave about the same word gains as reading or listening (Feng & Webb, 2019). |
| Subtitles in the same language | Learners understand video better with same-language subtitles than with none (Montero Perez et al., 2013, a meta-analysis). |
| Two languages at once | Understanding is as good as with subtitles in your own language, but learners spend more time reading the translation (Wang & Pellicer-Sánchez, 2022a). Time spent looking at the new word itself, not at its translation, predicted which words were learned (Wang & Pellicer-Sánchez, 2022b). On a second viewing, attention moves to the language being learned (Zhong et al., 2026). |
| Episode prep | Learning a programme's most frequent less-common words beforehand raises the share of words you know while you watch (Webb, 2010). This is a word-count study, not a learning experiment. |
| Clips in Anki | Spreading practice out over time has a medium-to-large effect on second-language learning, across 48 experiments (Kim & Webb, 2022). Spaced recall with feedback beat studying and then cramming (Karataş et al., 2021). |
| Shadowing | Shadowing improved how well learners hear the sounds of the language, and the listening of lower-level learners (Hamada, 2015). Eight weeks of short shadowing sessions, recording themselves, made learners' free speech easier to understand and more fluent; their accent did not change (Foote & McDonough, 2017). |
| Melody score, Dictation | Not tested in these studies. Treat the melody score as a rough guide. |

What this means for using it:

- Keep the language you're learning on top, and look at the translation only when you're lost: **Translation: Peek** makes that the default. On a second viewing, try **Hide**.
- Save a handful of clips per episode and review them in Anki every day.
- Shadow for about 10 minutes, a few times a week, and listen back to yourself.
- The extension trains listening, vocabulary and imitation. To learn to say your own sentences you still need to talk with people.

The summaries above come from the papers' abstracts and from how later papers describe them.

### References

- Feng, Y., & Webb, S. (2019). Learning vocabulary through reading, listening, and viewing. *Studies in Second Language Acquisition*. https://doi.org/10.1017/s0272263119000494
- Foote, J. A., & McDonough, K. (2017). Using shadowing with mobile technology to improve L2 pronunciation. *Journal of Second Language Pronunciation, 3*(1). https://doi.org/10.1075/jslp.3.1.02foo
- Hamada, Y. (2015). Shadowing: Who benefits and how? Uncovering a booming EFL teaching technique for listening comprehension. *Language Teaching Research*. https://doi.org/10.1177/1362168815597504
- Karataş, N. B., Özemir, O., Lovelett, J. T., et al. (2021). Improving second language vocabulary learning and retention by leveraging memory enhancement techniques: A multidomain pedagogical approach. *Language Teaching Research*. https://doi.org/10.1177/13621688211053525
- Kim, S. K., & Webb, S. (2022). The effects of spaced practice on second language learning: A meta-analysis. *Language Learning*. https://doi.org/10.1111/lang.12479
- Montero Perez, M., Van Den Noortgate, W., & Desmet, P. (2013). Captioned video for L2 listening and vocabulary learning: A meta-analysis. *System*. https://doi.org/10.1016/j.system.2013.07.013
- Peters, E., & Webb, S. (2018). Incidental vocabulary acquisition through viewing L2 television and factors that affect learning. *Studies in Second Language Acquisition*. https://doi.org/10.1017/s0272263117000407
- Wang, A., & Pellicer-Sánchez, A. (2022a). Examining the effectiveness of bilingual subtitles for comprehension: An eye-tracking study. *Studies in Second Language Acquisition*. https://doi.org/10.1017/s0272263122000493
- Wang, A., & Pellicer-Sánchez, A. (2022b). Incidental vocabulary learning from bilingual subtitled viewing: An eye-tracking study. *Language Learning*. https://doi.org/10.1111/lang.12495
- Webb, S. (2010). Pre-learning low-frequency vocabulary in second language television programmes. *Language Teaching Research*. https://doi.org/10.1177/1362168810375371
- Zhong, W., Yang, Y., & Liu, R. (2026). Effects of repeated viewing on attention to bilingual subtitles and L2 incidental vocabulary learning: An eye-tracking study. *TESOL Quarterly*. https://doi.org/10.1002/tesq.70153

## How it finds subtitles

| Site | How it works |
| --- | --- |
| Netflix | Reads the subtitle list in the player's data and downloads the WebVTT files. Netflix sends some languages only after you pick them once in its own subtitle menu. These are marked in the extension menu. |
| YouTube | Uses the video's captions, plus YouTube's automatic translation into any language. Turn on CC once per video so the extension can reuse that request. |
| Other sites | Uses `<track>` subtitles and any `.vtt` / `.srt` / `.ttml` file the player downloads. |

## Privacy

Everything runs in your browser. The extension sends nothing anywhere. It downloads subtitle files from the same servers the site's own player uses, and stores only your settings (languages, colours, sizes) in Chrome's sync storage.
Audio clips stay in the extension's own storage on your computer. Auto-pick, only when you click it, sends the episode's subtitle text to Anthropic's API with your own key. They go to Anki only through AnkiConnect on your own computer (`127.0.0.1`), and only when you ask.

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
| `background.js` | Backup downloader for Netflix subtitle files. Starts and stops recording, handles the ⌥S shortcut, sends clips to Anki. |
| `offscreen.*`, `recorder-worklet.js` | The recorder: keeps the last 2 minutes of the tab's sound and cuts out a line as a WAV file. |
| `clips.*` | The clips page: listen, send to Anki, save to Downloads. |
| `sidepanel.*` | The Phrases panel: every line of the episode, pick and save. |
| `clips-db.js`, `anki.js` | Clip storage (IndexedDB) and the AnkiConnect connection. |
| `bridge/multisub_bridge.py`, `.claude/skills/pick-phrases/` | The Claude Code bridge and the `/pick-phrases` skill. |
| `agent.js`, `vendor/anthropic-sdk.js` | Auto-pick: asks Claude which phrases to save. The SDK is the official Anthropic SDK bundled into one file (see `vendor/README.md`). |

## License

MIT


## Episode prep (📚 Prep in the Phrases panel)

Before you watch, get the 10–20 words and phrases most likely to stop you in this episode, each with its dictionary form, meaning, why it matters and the line where you hear it.
- **Make warm-up list** uses your Anthropic API key (as Auto-pick does) at the level set under Auto-pick. Without a key: record the tab and type `/episode-prep` in Claude Code (optionally with a level and a number, e.g. `/episode-prep B1 15`).
- ▶ plays the word's line in the video, the time jumps to it. **Hide meanings** blurs the meanings so you can test yourself (click a word to reveal it). Tick the ones you know.
- While you watch, the words you don't know yet are **underlined in blue** in the subtitles.
- **Save as clips** records the line of each word you don't know yet as a clip, with the word and its meaning as the note (and sends them to Anki if ticked).
- The list is kept per episode (the last 40 episodes).
