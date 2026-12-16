# Third-party notices

Parts of `adapters/desktop/` (pcm, resampler, hallucination filter, STT engine wrapper, mic source) are
new code adapted from patterns in `@juicesharp/rpiv-voice` (MIT). It is NOT a dependency.

---

MIT License

Copyright (c) 2026 juicesharp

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

---

## Supertonic 3 TTS model (downloaded at runtime, not bundled)

`/handsfree download tts` fetches `sherpa-onnx-supertonic-3-tts-int8-2026-05-11` from the k2-fsa/sherpa-onnx
release `tts-models` into `~/.pi/models/supertonic-3/`. Per the model README (copied into that folder with
`LICENSE`): the sample code is MIT (c) 2025 Supertone Inc.; **the model weights are released under the
OpenRAIL-M licence** (https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE), which carries
use-based restrictions the user must respect. The runtime `sherpa-onnx-node` is Apache-2.0. Nothing from the
model is redistributed by this extension.

---

## Fallback TTS models (downloaded at runtime on request, not bundled)

`/handsfree download piper-fr|piper-de|kokoro-ja` fetches archives from the k2-fsa/sherpa-onnx release `tts-models` into `~/.pi/models/`. Licences per the MODEL_CARD / LICENSE files inside the archives and the voice sources:

- `vits-piper-fr_FR-siwis-medium-int8`: voice data SIWIS (Univ. of Edinburgh), **CC BY 4.0**; Piper model finetuned from the lessac voice. Attribution required if redistributed.
- `vits-piper-de_DE-thorsten-medium-int8`: Thorsten-Voice dataset, **CC0**.
- `kokoro-int8-multi-lang-v1_0`: Kokoro-82M weights **Apache-2.0** (LICENSE inside the archive); the Japanese voices are trained on Koniwa tnc (**CC BY 3.0**) among others (Kokoro VOICES.md / README); `ff_siwis` on SIWIS (CC BY 4.0).
- All three archives contain `espeak-ng-data/`; espeak-ng is **GPL-3.0** (see its repository). Not redistributed by this extension.
- Not used: Piper `ja_JP-hi_fi_captain` (CC BY-NC-SA 4.0, not packaged for sherpa-onnx).
