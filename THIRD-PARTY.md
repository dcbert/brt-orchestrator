# Parts made by others

BRT is under the [Apache License 2.0](LICENSE). It uses and ships these parts, which keep their own licences.

## In this repository

| Part | Licence | Where |
|---|---|---|
| [shadcn/ui](https://github.com/shadcn-ui/ui) components, changed for BRT | MIT, text below | `packages/web/src/components/ui/` |
| Default seccomp profile of [Docker (Moby)](https://github.com/moby/moby), changed for the sandbox | Apache-2.0 | `deploy/runner.seccomp.json` |
| Licence texts of the two fonts | SIL Open Font License 1.1 | `packages/web/public/licenses/` |

## In the web page

The build writes the licences of all code in the page to `licenses/third-party.txt`, next to the licences of the fonts Figtree and Red Hat Mono (SIL Open Font License 1.1). A running server shows them at `/licenses/third-party.txt`, `/licenses/figtree-OFL.txt` and `/licenses/red-hat-mono-OFL.txt`.

## In the documentation website

The built website (`docs/`) ships code of these packages. The build writes the licence texts of all packages in it, with their versions, to `licenses/third-party.txt`, and stops when a package has none. The footer of the start page links to that file.

| Part | Licence | Copyright |
|---|---|---|
| [VitePress](https://github.com/vuejs/vitepress) with its default theme | MIT | 2019-present, Yuxi (Evan) You |
| [DocSearch](https://github.com/algolia/docsearch), only its styles | MIT | Algolia, Inc. and contributors |
| [Vue](https://github.com/vuejs/core) | MIT | 2018-present, Yuxi (Evan) You |
| [VueUse](https://github.com/vueuse/vueuse) | MIT | 2019-present, Anthony Fu |
| [MiniSearch](https://github.com/lucaong/minisearch), the search | MIT | 2022, Luca Ongaro |
| [mark.js](https://github.com/julkue/mark.js), the marks in the search results | MIT | 2014-2018, Julian Kühnel |
| [focus-trap](https://github.com/focus-trap/focus-trap) and [tabbable](https://github.com/focus-trap/tabbable) | MIT | 2015-2016, David Clark |
| [Mermaid](https://github.com/mermaid-js/mermaid), the diagrams | MIT | 2014-2026, Knut Sveidqvist |
| GitHub mark of [Simple Icons](https://github.com/simple-icons/simple-icons) | CC0-1.0 | none |
| Fonts [Figtree](https://github.com/erikdkennedy/figtree) and [Red Hat Mono](https://github.com/RedHatOfficial/RedHatFont) | SIL Open Font License 1.1 | in the texts at `/licenses/` of the website |

Mermaid holds code that it took over from these projects. Their notices are in the files `THIRD_PARTY_NOTICES` of the packages `mermaid` and `@mermaid-js/*`.

| Project | Licence | Copyright |
|---|---|---|
| d3-sankey, d3-array, d3-shape | BSD-3-Clause | 2010-2020, Mike Bostock |
| d3-hierarchy, d3-format | ISC | 2010-2026, Mike Bostock |
| venn.js | MIT | 2013, Ben Frederickson; 2021, Samuel Gratzl |
| fmin | BSD-3-Clause | 2016, Ben Frederickson |
| ZenUML Core | MIT | 2022, Peng Xiao |
| sanitize-url | MIT | 2017, Braintree |
| mermaid-ascii | MIT | 2023, Alexander Grooff |

## In the images

An image has everything of its base image, and each npm package has its licence in its folder in `node_modules`.

| Part | Licence | Image |
|---|---|---|
| Node.js on Debian, with the packages of Debian | MIT for Node.js; Debian packages: `/usr/share/doc/<package>/copyright` in the image | both |
| [ws](https://github.com/websockets/ws), [zod](https://github.com/colinhacks/zod) | MIT | both |
| [git](https://git-scm.com), built from source | GPL-2.0-only | worker |
| [bubblewrap](https://github.com/containers/bubblewrap), built from source | LGPL-2.0-or-later | worker |
| [GitHub CLI](https://github.com/cli/cli) | MIT | worker |
| [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) with Claude Code | **Not open source.** © Anthropic PBC, under [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) | worker |

Grok Build of xAI is not in this repository and not in a published image. It is in a worker image only when you build it with [`BRT_AGENTS`](docs/guides/coding-agents.md): the build then downloads it from xAI, under the terms of xAI. The same for [opencode](https://github.com/anomalyco/opencode), which is under the MIT licence: the build downloads it from its releases on GitHub.

`deploy/Dockerfile.runner` names the exact versions and sources of git, bubblewrap and the GitHub CLI.

The licence of BRT gives no rights to the Claude Agent SDK and Claude Code. When you build the worker image yourself, npm downloads them for you from Anthropic. Before you give a built worker image to others, check that Anthropic's terms allow it, and offer the sources of git and bubblewrap as their licences ask.

## shadcn/ui

MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
