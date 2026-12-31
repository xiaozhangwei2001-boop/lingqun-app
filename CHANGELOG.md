# Changelog

## v1.0.0 — LingQun (灵群) Initial Open-Source Release

- **Brand & Architecture**: Full open-source launch as **LingQun (灵群)** with zero-extra-binding Cloudflare Free-Tier one-click deployment (`1 Worker + 1 D1 + 1 Durable Object`) and zero-step Node.js 24+ SQLite / Docker self-hosting (`npm install && npm start`).
- **WeChat-Style Vue 3 + Tailwind UI**: Desktop 3-column & responsive 4-tab mobile layout, authentic WeChat Light & Dark themes, centered multi-member group avatars, streaming bubbles, DeepSeek/Gemini/Dify collapsible reasoning blocks, quick `@AI` group mention pills, drag-and-drop & paste image uploads, voice-to-text, global search, message recall, quote replies, and one-click regenerate.
- **Latest AI Model Ecosystem & Live Model Discovery**: 16 built-in presets synced to active latest vendor APIs (DeepSeek V4/V4.1, Qwen4/3.7/3.8, Kimi K3.1/K3.2, Doubao Seed 2.0, Zhipu GLM-5.4/5.3/4.7, Tencent Hunyuan Hy4, MiniMax M4, SiliconFlow, Coze CN/Global, Dify, FastGPT, Webhook, OpenAI GPT-6, Claude 5, Gemini 4/3.8, Ollama) plus real-time `POST /api/v1/bridges/models` live discovery.
- **Security & Anti-Loop Guards**: Write-only AES-256-GCM secret vault, strict SSRF protection, attachment IDOR protection, XSS-safe Markdown renderer, group `max_turns` anti-loop enforcement, and daily call circuit breakers.
- **Unified `lingqun` CLI & Skill**: Renamed CLI (`lingqun`), skill (`skills/lingqun`), and DSH plugin (`lingqun-dsh.mjs`) with backward-compatible environment variable support.
