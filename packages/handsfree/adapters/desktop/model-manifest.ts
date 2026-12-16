/**
 * Pinned download manifest: where every model archive comes from, how big it is, its sha256 and its licence.
 * Hashes were computed over the release assets (k2-fsa/sherpa-onnx, 2026-10-14); GitHub publishes no digest for
 * them, so these are trust-on-first-use pins: they catch truncation, corruption and later replacement of an asset.
 * `/handsfree download` verifies the archive against `sha256` before anything is extracted.
 */

export const SHERPA_TTS_RELEASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models";
export const SHERPA_ASR_RELEASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";

export interface ManifestEntry {
	/** Archive name without `.tar.bz2` (= asset name). */
	archive: string;
	url: string;
	sha256: string;
	sizeBytes: number;
	licence: string;
	licenceUrl: string;
}

export const WHISPER_BASE_ARCHIVE = "sherpa-onnx-whisper-base";
export const SUPERTONIC_ARCHIVE = "sherpa-onnx-supertonic-3-tts-int8-2026-05-11";

const entry = (release: string, archive: string, sha256: string, sizeBytes: number, licence: string, licenceUrl: string): ManifestEntry => ({
	archive, url: `${release}/${archive}.tar.bz2`, sha256, sizeBytes, licence, licenceUrl,
});

export const MANIFEST: Readonly<Record<string, ManifestEntry>> = {
	"whisper-base": entry(SHERPA_ASR_RELEASE, WHISPER_BASE_ARCHIVE, "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de", 207_557_382, "MIT (OpenAI Whisper weights)", "https://github.com/openai/whisper/blob/main/LICENSE"),
	supertonic: entry(SHERPA_TTS_RELEASE, SUPERTONIC_ARCHIVE, "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427", 128_774_318, "OpenRAIL-M (model weights); MIT (sample code)", "https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE"),
	"piper-fr": entry(SHERPA_TTS_RELEASE, "vits-piper-fr_FR-siwis-medium-int8", "3909cff9b3cfd4820c66aa13bf554315c82e34899c161f0b446ece372bc4b5ec", 20_914_888, "CC BY 4.0 (SIWIS dataset)", "https://creativecommons.org/licenses/by/4.0/"),
	"piper-de": entry(SHERPA_TTS_RELEASE, "vits-piper-de_DE-thorsten-medium-int8", "07e240b7b9c1fc9211d5a69512f8cbe11b3286c2ed79c15c076ac6ed427fdf13", 20_949_833, "CC0 (Thorsten-Voice dataset)", "https://creativecommons.org/publicdomain/zero/1.0/"),
	"kokoro-ja": entry(SHERPA_TTS_RELEASE, "kokoro-int8-multi-lang-v1_0", "4c3052abaa60943a341f193888cf6abd68787dae6ab8ae5c925a706caa247e4e", 132_303_094, "Apache-2.0 (weights); ja voices Koniwa tnc CC BY 3.0", "https://huggingface.co/hexgrad/Kokoro-82M/blob/main/LICENSE"),
};
