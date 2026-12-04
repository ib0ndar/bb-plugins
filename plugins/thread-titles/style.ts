// The title style: edit here, then `bb plugin reload thread-titles`.
export const STYLE = `Title style for this user. These rules replace any length, language, case or wording rules in the request below.

- English, always, whatever language the task is written in. Translate the subject; keep product names and code identifiers as written (BB, Codex, Claude).
- 2 or 3 words. Never more than 4.
- A noun phrase that names the subject of the work, the way a person labels a folder. No leading verb (not "Fix", "Design", "Check", "Find").
- Sentence case: capitalize the first word only, plus proper nouns and acronyms.
- No articles, quotes, colons or trailing punctuation.

Examples (task → title):
- Спроектировать персональный бюджетный плагин для BB → Budget plugin
- Множество тредов упали из-за нехватки квоты, возобнови их → Quota resume
- Как сейчас генерируется название для тредов в bb? Хочу 2-3 слова → Thread titles
- Добавь кэш для запросов к API → API request cache
- Сравни две библиотеки для графиков → Chart library choice
- Найди, почему исчезла вкладка provider → Missing provider tab
- Какую модель выбрать для ревью? → Model choice
- Агенты, которые работают постоянно в фоне → Always-on agents`;
