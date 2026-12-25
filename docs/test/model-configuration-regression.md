# Custom model configuration regression

Exercise the public Settings > Models credential flow and the configured provider's real request path with a controlled endpoint.

| Scenario | Expected behavior | Deterministic coverage | Desktop verification | Native verification |
| --- | --- | --- | --- | --- |
| Custom OpenAI-compatible endpoint | Settings explains the compatible protocol and collects an optional label, endpoint, exact model ID, key, and maximum output tokens. A blank output limit is not persisted and resolves to 16,384 only at runtime; an output limit equal to or above the window is rejected. The window is not asked for: a known model id takes its catalog window (smallest across providers, capped at 200,000), other ids use 131,072. Only an actual HTTP 400/413 response with applicable generic codes and explicit token-overrun detail can trigger wording-based recovery. A rejected endpoint setting falls back to the same configured model's default thinking only for the structured rejection of the applicable field. The Composer row shows the localized provider, saved label, and exact user-owned model ID, and remains directly selectable because there is no alternative model to disclose | auth, IPC, external-provider, core-agent provider, and Renderer add-account tests | Settings creates the custom entry through the real form, restarts, verifies private fields stay hidden, and Composer verifies the direct provider row before deletion | Not required |

When a configured model or connection changes, verify native search on its exact API route. Test the direct, Codex and Google routes separately, including unsupported-model fallback and persisted replay.

Compare the visible configured-model order across **Add model**, the saved entry editor and the Composer version menu. Check the bundled list on first launch and the exact public catalog order after refresh and restart, including newly pinned models. Picker rules must leave saved model identifiers usable.
