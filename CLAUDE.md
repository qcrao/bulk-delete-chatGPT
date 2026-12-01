# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Chrome extension called "ChatGPT Bulk Delete" that allows users to bulk delete/archive conversations on ChatGPT pages. It's a Manifest V3 Chrome extension with no build process - the JavaScript files run directly in the browser.

## Architecture

### Core Components

- **manifest.json**: Chrome extension manifest (v3) defining permissions, content scripts, and popup
- **popup.html/popup.js/popup.css**: Extension popup UI with buttons for different operations
- **background.js**: Service worker for Chrome extension background tasks
- **Content Scripts** (injected into ChatGPT pages):
  - `globals.js`: Shared constants and selectors for ChatGPT UI elements
  - `i18n.js`: Translations, language detection and formatting (see Internationalization)
  - `utils.js`: Utility functions including analytics
  - `addCheckboxes.js`: Adds checkboxes to conversation items
  - `bulkDeleteConversations.js`: Handles bulk deletion logic
  - `bulkArchiveConversations.js`: Handles bulk archiving (premium feature)
  - `bulkExportConversations.js` + `conversationExport.js`: Bulk export to Markdown with images, one .zip download. Reads through ChatGPT's `/backend-api` (`chatgptApi.js` `get()`), random gap between requests (`UI_CONFIG.EXPORT`); free plan: one export run a day, max 10 per run (worker `/usage/claim` action `export`)
  - `toggleCheckboxes.js`: Toggle all checkboxes on/off
  - `removeCheckboxes.js`: Removes all added checkboxes

### Key Architecture Patterns

- **Content Script Injection**: Scripts are injected into `chat.openai.com` and `chatgpt.com` pages
- **DOM Manipulation**: Heavy use of DOM selectors to interact with ChatGPT's UI
- **Event-Driven**: Uses Chrome messaging API for popup ↔ content script communication
- **Progressive Enhancement**: Adds UI elements (checkboxes) to existing ChatGPT interface
- **Premium Features**: Bulk archive requires paid membership verification via external API

### Critical UI Selectors (globals.js)

The extension relies on specific CSS selectors to interact with ChatGPT's UI:
- `HISTORY`: History container with chat list
- `CONVERSATION_SELECTOR`: Individual conversation links (`a` tags)
- `TITLE_SELECTOR`: Conversation title elements
- `INTERACTIVE_ELEMENT_SELECTOR`: Hoverable/clickable elements

## Development Workflow

### No Build Process
This extension has no build system - files are loaded directly. Changes to any `.js`, `.html`, or `.css` files require:
1. Making changes to source files
2. Reloading the extension in Chrome (`chrome://extensions/`)
3. Testing on ChatGPT pages

### Testing
- Load extension in Chrome developer mode
- Navigate to `https://chat.openai.com` or `https://chatgpt.com`
- Test functionality with actual ChatGPT conversations
- Monitor browser console for errors/logs

### Release regression test (required before every release)
After any change, and before packaging, run `scripts/regression-delete.sh` (at least 3 throwaway conversations) and require `RESULT: PASS`. It creates test chats in ego-browser's signed-in ChatGPT, bulk deletes them with this repo's code and verifies them server-side. Prerequisites, what it checks, the timing baseline and what it does not cover are in `docs/regression-test.md`.

### Deployment
- Update `version` in `manifest.json`
- Package as `.zip` file for Chrome Web Store submission
- No compilation or bundling required

## Key Technical Details

### Chrome Extension Permissions
- `scripting`: To inject content scripts
- `activeTab`: To access current tab content
- `identity`, `identity.email`: For user authentication (premium features)
- Host permission for `bulk-delete-chatgpt-worker.qcrao.com`

### ChatGPT UI Integration
- Uses mouse events (`mouseover`, `pointer down`) to trigger ChatGPT's context menus
- Waits for dynamic elements to appear/disappear using polling with timeouts
- Handles ChatGPT's dynamic UI updates and element recreation

### Premium Feature Architecture
- Local storage caching of membership status
- External API verification at bulk-delete-chatgpt-worker domain
- Payment flow integration for bulk archive feature

## Internationalization (i18n)

- UI strings live in `locales/<code>.json`, one file per language in ChatGPT's App language menu (66 codes, listed in `LOCALES` in `i18n.js`). `locales/en.json` is the source of truth (`{ key: { message, description } }`); other files are flat (`{ key: message }`). Missing keys fall back to English.
- Messages use an ICU MessageFormat subset: `{name}`, `{n, plural, one {# chat} other {# chats}}`, `{x, select, ...}`, plus rich-text tags such as `<b>…</b>` that fill `data-i18n-slot` templates (text only, never innerHTML).
- Language: a manual choice in Settings (`BulkDeleteChatGPT_localeOverride`) wins; otherwise the ChatGPT page's `<html lang>` (set from ChatGPT's App language; the content script stores it in `BulkDeleteChatGPT_pageLang` for the popup), then the browser language, then English. `ar`, `fa` and `ur` are right-to-left.
- Popup: `data-i18n`, `data-i18n-title`, `data-i18n-aria-label`, `data-i18n-args` in `popup.html`; `t()` in `popup.js`. Content scripts use `window.BDI18n.t()`; their catalogs come from the background (`getLocaleCatalog`) so nothing is web-accessible.
- Adding or changing a string: edit `locales/en.json` (with a description), translate the key in every other file, then run `node scripts/i18n-check.mjs` (keys, arguments, tags, plural categories, store-description length). `--write` regenerates `_locales/` (manifest description and toolbar title, for the languages Chrome accepts). `scripts/package-extensions.sh` refuses to package if the check fails.
- Prices are always US dollars, formatted per language with `BDI18n.formatUsd`. Use logical CSS properties (`inset-inline-start`, `padding-inline-start`, `text-align: start`) so right-to-left layouts work.

## Common Issues & Debugging

### Selector Breakage
ChatGPT frequently updates their UI, breaking selectors in `config.js`. When functionality fails:
1. Inspect ChatGPT page elements in browser dev tools
2. Update selectors in `UI_CONFIG.SELECTORS` in `config.js`
3. Test with extension reload

## Refactored Architecture (Post-2024)

### Modular Structure
- **config.js**: Centralized configuration management (API URLs, selectors, constants)
- **globals.js**: Global state management with proper encapsulation
- **utils.js**: Common utilities (API calls, Chrome messaging, DOM helpers)
- **domHandler.js**: DOM manipulation and event handling utilities
- **conversationHandler.js**: Business logic for delete/archive operations

### Script Loading Order
Scripts load in dependency order via manifest.json:
1. `i18n.js` - Translations (`window.BDI18n`)
1. `config.js` - Configuration constants
2. `globals.js` - Global state
3. `utils.js` - Utility functions
4. `domHandler.js` - DOM helpers
5. `conversationHandler.js` - Business logic
6. Operation-specific scripts (`addCheckboxes.js`, etc.)

### Content Script Loading
Scripts now load automatically in proper order via manifest.json. No manual dependency management needed.