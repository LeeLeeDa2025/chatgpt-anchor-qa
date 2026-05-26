# ChatGPT Anchor Q&A

A Chrome browser extension that adds inline threaded Q&A to ChatGPT responses. Instead of long linear conversations, users can ask follow-up questions anchored to specific paragraphs, with answers expanding inline like a collapsible tree.

## Why

When ChatGPT gives a long multi-paragraph answer, users often encounter unfamiliar concepts in the middle paragraphs. Traditional follow-ups append to the bottom, forcing constant scrolling between the original answer and follow-up responses. This extension turns linear chat into a collapsible tree structure — questions branch out from the paragraph they reference.

## How It Works

1. Hover any paragraph in a ChatGPT assistant response → a `+` anchor button appears
2. Click it → an inline question input opens below that paragraph
3. Type a follow-up question and submit → the extension fills the ChatGPT input with contextualized question and sends it
4. When ChatGPT responds → the answer is copied inline below the anchor paragraph, and the original message pair at the bottom is collapsed
5. The inline answer supports recursive anchoring (ask questions about the answer too)
6. All thread data persists in localStorage per conversation

## Project Structure

```
chatgpt-anchor-qa/
├── CLAUDE.md          # This file
├── manifest.json      # Chrome Extension Manifest V3
├── content.js         # Main content script (all logic)
├── content.css        # Injected styles
└── icons/             # Extension icons (16, 48, 128)
```

## Architecture

Single content script injected into `https://chatgpt.com/*`. No background worker, no options page — keeps it simple.

### Modules (within content.js)

- **ChatController** — Programmatically fills ChatGPT's input, submits, waits for streaming response to complete
- **DOM Observer** — MutationObserver watching for new assistant messages in the conversation
- **Message Parser** — Identifies anchorable block elements (`<p>`, `<li>`, etc.) within messages
- **Thread Manager** — CRUD for the question thread tree, localStorage persistence keyed by conversation ID
- **UI Renderer** — Creates anchor buttons, inline input boxes, thread answer cards, collapsed original message bars

### Data Model

```
ThreadNode {
  id: string
  question: string          // User's follow-up question
  answer: string            // GPT's response text
  parentParagraph: string   // The paragraph this question anchors to
  children: ThreadNode[]    // Recursive sub-threads
  expanded: boolean
  pending: boolean          // True while waiting for GPT response
}
```

### Key Design Decisions

- **Reuses ChatGPT session** — No API key needed. Fills the page's own input box to send questions.
- **Copies + Collapses** — Answer text is copied inline (not moved), and the original at the bottom is collapsed via CSS. ChatGPT's internal conversation state is preserved.
- **localStorage persistence** — Thread trees survive page refreshes. Keyed by conversation ID extracted from the URL.
- **Recursive** — Thread answers are parsed for anchorable paragraphs just like main messages.

## Development

### Loading in Chrome
1. Go to `chrome://extensions`
2. Enable "Developer mode"
3. Click "Load unpacked" → select the `chatgpt-anchor-qa/` directory
4. After making changes, click the reload icon on the extension card

### ChatGPT DOM Notes
ChatGPT's DOM structure changes periodically. Key selectors used (with fallbacks):
- **Input area**: `#prompt-textarea`, `div.ProseMirror`, or `textarea[placeholder]`
- **Send button**: `[data-testid="send-button"]`, `button[aria-label]`
- **Assistant messages**: `[data-message-author-role="assistant"]`
- **Message content**: `div.markdown`, `.prose`, or the message article itself

### Streaming Detection
ChatGPT streams responses. The extension detects completion by:
1. Watching for a DOM node to stop changing for 1.5s (stable check)
2. Timeout fallback of 60s

### Dark Mode
CSS uses CSS custom properties. Theme detection via `window.matchMedia('(prefers-color-scheme: dark)')` plus checking ChatGPT's own HTML attribute for theme.
