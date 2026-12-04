# Thread Titles

A bb AI service that writes thread titles in one fixed style: English, 2-3 words, a noun phrase.

bb still builds the title prompt (task, follow-ups, current title); this plugin puts the style from `style.ts` before it and a reminder after it. It asks Codex `gpt-6-luna` first, then the OpenCode Go subscription (GLM 5.3 Flash, DeepSeek V4.1 Flash, reasoning off), and only then paid Gemini 3.5 Flash Lite via OpenCode's OpenRouter key. A model that refuses (usage limit, outage) is skipped for 10 minutes; when the running model is slow for 2 s the next starts too, and the first answer wins. Go is called directly (bb's model catalog does not list it) with the credential OpenCode keeps in `~/.local/share/opencode/opencode.db`, read only, as bb's Go usage collector does, with its own user agent and an `x-opencode-session` header as Go asks of third-party clients. bb gives a title 8 seconds and cancels the request after that; the plugin keeps no timer of its own.

- Install: `bb plugin install git:github.com/werserk/bb-plugins --plugin thread-titles` (needs an OpenCode Go sign-in on the bb server).
- Use it: `bb settings ai-services set thread-title styled-titles --plugin thread-titles`
- Go back: `bb settings ai-services set thread-title automatic`
- Change the style: edit `style.ts`, then `bb plugin build && bb plugin reload thread-titles`.

Codex and OpenRouter go through bb's AI generation API (`experimental_models`/`experimental_generate`), which only a patched bb build had. On stock bb it logs a warning and uses OpenCode Go only.
