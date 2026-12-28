# TC Lingo

[日本語](README.md) · **English** · [简体中文](README.zh.md)

TC Lingo is a language-learning app for retrieval practice, structured writing feedback, and repeated practice on the same topic. Write in your own words, get feedback, and try the same question again.

[Try a sample in TC Lingo](https://tik-choco.github.io/tc-lingo/). Choose **Try a sample first** in the welcome dialog. From Practice, choose **Try a sample**, then **Show sample correction**. No installation or model setup is needed.

TC Lingo is part of the tik-choco family. It runs without a backend and uses your own LLM API key with an OpenAI-compatible endpoint.

## Setup

```sh
npm install
npm run dev
```

The development server starts at `http://localhost:5173/` or uses another port if 5173 is taken.

```sh
npm run build     # 本番ビルド(tsc -b && vite build)
npm run preview   # ビルド結果のプレビュー
```

## Usage

1. In **Settings**, set your target language (for example, English), native language (for example, Japanese), and LLM connection details (baseUrl, API key, and model name).
2. In **Practice**, request a suggested topic or enter your own. Write your response and select **Ask the AI for feedback**. You’ll get a corrected version, an explanation, and a follow-up question you can answer right away.
3. Select **Turn mistakes into cards** to add the expressions you got wrong to the spaced repetition deck in **Cards**.
4. In **Review**, recall each answer before revealing it.
5. The app records up to three attempts per topic (the first attempt, a same-day revision, and a later retry). Compare them in **History**.

### Back up your learning data

Before you reset or replace a device, save your learning data to a JSON file in **Settings → Sync & backup → Backup file** (the Cards tab links there too). One device is enough, and nothing is sent anywhere. Copy the file off the device before you reset it.

- Included: cards and their review schedule, topics, practice history, reading passages, conversations, level estimates, and daily review counts (with the random number used to count each device separately)
- Not included: settings, AI connections and API keys, IDs and secret keys, vault codes, and assistant chats
- The file is not encrypted.
- Restoring merges the file with the data already on the device. For the same item, the more recently updated one is kept, and items you deleted on that device are not brought back. A damaged file is rejected without changing anything.

## LLM Connection

LLM settings use the connection, task, and serving features in `@tik-choco/mistai` v0.9.0. HTTP and room connections appear in the same list. Each task selects a model using `{providerId, model}`. Reasoning effort is saved per task. Requests omit `temperature`. Enable serving for each room and select the HTTP model to share.

Connection details, default models, and text-to-speech (TTS) settings are stored in `tc-shared-llm-config-v1`, which is shared across the tik-choco family. The app migrates legacy presets and room settings on load and keeps the legacy shared fields for apps that have yet to migrate. Tasks, serving settings, recently used models, and language-specific voices are stored in the app. Voices are saved per TTS connection and model.

Run `npm test` and `npm run build` to verify changes. The build checks for matching translation keys and non-blank translations in Japanese, English, Simplified Chinese, and Traditional Chinese.

Production builds embed a CSP (`script-src`, `object-src`, `base-uri` and `worker-src`) in a `<meta>` tag (`vite-csp.ts`). With Playwright Chromium installed, run `npm run test:csp` after building to check for violations. When adding an agent tool, register its input schema in `toolSchemas` in `src/lib/agent-tools/schemas.ts`.

To check automatic sync between two real browsers, run `npm run test:did-sync` after building. The steps and results are in [docs/did-sync-check.md](docs/did-sync-check.md) (Japanese). The key exchange and its limits are described in [docs/did-sync-key-exchange.md](docs/did-sync-key-exchange.md) (Japanese).

## Integration with the tik-choco Family

TC Lingo integrates with other apps on the same origin through `localStorage` and the shared protocol. It uses `@tik-choco/mistai/llm-config` for the LLM settings schema, storage, and model resolution.
