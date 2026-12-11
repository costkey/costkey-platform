/**
 * A provider's website is not its API. On 2026-12-10 a merchant-logo job fetched
 * eleven logo paths from rumik.ai and every one was stored as a Rumik
 * "mulberry" voice call. Only API hosts may match a provider's extractor.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findExtractor } from "../telemetry/providers/registry.js";

const WEBSITE_REQUESTS = [
  "https://rumik.ai/",
  "https://rumik.ai/logo.png",
  "https://rumik.ai/logo.svg",
  "https://rumik.ai/assets/logo.png",
  "https://rumik.ai/assets/logo.svg",
  "https://rumik.ai/assets/images/logo.png",
  "https://rumik.ai/assets/images/logo.svg",
  "https://rumik.ai/brand/logo.png",
  "https://rumik.ai/brand/logo.svg",
  "https://rumik.ai/brand/logo-dark.png",
  "https://rumik.ai/brand/logo-light.png",
  "https://www.rumik.ai/favicon.ico",
  "https://elevenlabs.io/logo.png",
  "https://www.elevenlabs.io/favicon.ico",
  "https://help.elevenlabs.io/hc/en-us",
];

const API_REQUESTS: ReadonlyArray<[string, string]> = [
  ["https://silk-api.rumik.ai/v1/tts", "rumik"],
  ["https://api.elevenlabs.io/v1/text-to-speech/voice/with-timestamps", "elevenlabs"],
  ["https://api.us.elevenlabs.io/v1/text-to-speech/voice", "elevenlabs"],
  ["https://api.eu.residency.elevenlabs.io/v1/speech-to-text", "elevenlabs"],
];

describe("provider hosts", () => {
  for (const url of WEBSITE_REQUESTS) {
    it(`a website request is no provider's call: ${url}`, () => {
      assert.equal(findExtractor(new URL(url)), null);
    });
  }
  for (const [url, provider] of API_REQUESTS) {
    it(`an API request keeps its provider: ${url}`, () => {
      assert.equal(findExtractor(new URL(url))?.provider, provider);
    });
  }
});
