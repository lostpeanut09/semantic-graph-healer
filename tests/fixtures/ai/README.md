# Recorded AI provider fixtures

Recorded wire shapes transcribed from official documentation. No test in this
repository may touch live network; tests replay these payloads through an
injected transport instead.

Capture date for every fixture below: **2026-12-16**

| Fixture | Wire shape | Source |
|---------|------------|--------|
| `ollamaEmbed.json` | Ollama `POST /api/embed` response (`model`, `embeddings`, duration/count fields) | https://docs.ollama.com/api/embed |
| `ollamaChat.json` | Ollama `POST /api/chat` non-streaming response (`message.content` carrying WINNER/SCORE/WHY) | https://docs.ollama.com/api/chat |
| `ollamaChatStreamed.txt` | Ollama streaming NDJSON response (two lines; the shape a non-streaming request must avoid) | https://docs.ollama.com/api/streaming |
| `openAiEmbed.json` | OpenAI-compatible `POST /v1/embeddings` response (`data[].embedding`, `usage`) | https://platform.openai.com/docs/api-reference/embeddings |
| `openAiChat.json` | OpenAI-compatible `POST /v1/chat/completions` response (`choices[0].message.content`, `usage`) | https://platform.openai.com/docs/api-reference/chat |
| `rizzoSystemone.json` | Jev-compatible `POST /v1/systemone` response covering `noul`, `choice`, and `score` answers with probabilities | https://github.com/Rizzo-AI-Academy/rizzo-flow |
| `rizzoAbstain.json` | Jev-compatible abstention (`insufficient_evidence`, no probability fields) | https://github.com/Rizzo-AI-Academy/rizzo-flow |

Notes:

- The deprecated Ollama singular-plural embed path is affirmatively absent from
  every fixture; the supported path is `/api/embed`.
- Fixture values are synthetic recorded examples in the documented shapes,
  captured 2026-12-16, not live responses copied from a running server.
