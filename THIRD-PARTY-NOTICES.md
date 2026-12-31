# Third-party notices

OpenAurex is built and distributed by **Aurex Technology** under the MIT License
(see `LICENSE`). Its voice-first client, speech acceleration proxy and UI are
written from scratch, while reusing the following third-party components.

## MIT desktop-control core (Lenfaa)

OpenAurex bundles a Windows x64 desktop-control executable at
`runtime/engine/openaurex.exe`. It is derived from an MIT-licensed
desktop-control project by Lenfaa, with OpenAurex-specific branding, prompt
engineering and settings defaults layered on top. The upstream MIT copyright
and permission notice is reproduced verbatim at `runtime/engine/LICENSE`; the
upstream prompt references are kept at `runtime/engine/defaults/prompts/`, while
`runtime/engine/defaults/settings.toml` is regenerated from upstream templates
on startup and excluded from the repository via `.gitignore`.

```
MIT License

Copyright (c) 2026 Lenfaa

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The binary's complete dependency licenses (Rust crates etc.) are included
untouched at `runtime/engine/THIRD-PARTY-LICENSES.txt`.

## Electron / Chromium / Node.js

The desktop shell runs on Electron 45 (MIT), which bundles Chromium and Node.js
with their own licenses. When redistributing a packaged build, keep Electron's
`LICENSE` and `LICENSES.chromium.html` alongside the application.

## Trademarks

DeepSeek is a trademark of its respective owner. Google Gemini is referenced
only as a visual design inspiration; OpenAurex is not affiliated with, sponsored
by, or endorsed by DeepSeek or Google.
