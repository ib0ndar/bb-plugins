# Office Viewer for BB

> Fork of [VKirill/bb-plugin-office-viewer](https://github.com/VKirill/bb-plugin-office-viewer) v0.9.0
> by Kirill Vechkasov (MIT, see [LICENSE](LICENSE)), with network hardening for web page and file
> fetches (see [CHANGELOG](CHANGELOG.md)). Install from this repository:
> `bb plugin install git:github.com/werserk/bb-plugins --plugin office-viewer`.
> bb 0.51.0 builds it with warnings: `threadPanelAction`, `experimental_threadHeaderAction` and
> `openThreadPanel` are retired APIs that bb says keep working "only for existing plugins".
> npm 12 refuses the SheetJS tarball dependency by default: use `npm ci --allow-remote=root`.

Office Viewer adds file openers to BB for spreadsheets, Word documents, PowerPoint presentations, PDFs, HTML pages, images, video and audio. Spreadsheet editing, document viewing, media controls and chat quoting are available inside BB.

## Quick start

```sh
npm install
npm run build
bb plugin install .
```

Requires BB 0.43 or later. Choose Office Viewer in BB Settings → File openers if another plugin claims the same extensions.

## Documentation

- [Project overview](docs/overview.md)
- [Architecture](docs/architecture.md)
- [Features](docs/features/spreadsheets.md): [spreadsheets](docs/features/spreadsheets.md), [Word and PowerPoint](docs/features/office-documents.md), [PDF](docs/features/pdf.md), [HTML on devices](docs/features/html-layout.md), [media](docs/features/media.md)
- [API](docs/api.md)
- [Data model](docs/data-model.md)
- [Deployment](docs/deployment.md)
- [Gotchas](docs/gotchas.md)
