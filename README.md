# Boardgame Việt Online — Architecture Case Study & Code Samples

![Boardgame Việt Online — 12-Game Collection](docs/collection.png)

> **Live Production App:** [https://tabletopvn.click](https://tabletopvn.click)  
> **Repository Scope:** Architecture write-up, Mermaid system diagrams, and runnable, zero-dependency production code samples extracted from the private `tien-len-game` (Frontend) and `tien-len-backend` (Realtime Server) repositories.

---

### Tóm tắt Tiếng Việt

**Boardgame Việt Online** (`tabletopvn.click`) là nền tảng boardgame & cờ chiến thuật đa người chơi thời gian thực gồm **12 tựa game** (Cờ Vua, Cờ Tướng, Cờ Shogi, Cờ Vây, Caro, Tiến Lên, Cờ Cá Ngựa, Cờ Tỷ Phú, Mèo Nổ, Nemesis Protocol, PolyBlocks, Chrono Wars, Đăng Tiên Kỳ) tích hợp **4 engine cờ chuyên nghiệp** (**Stockfish 19**, **Pikafish NNUE**, **YaneuraOu V9 + Suisho5 NNUE**, **Pachi 12.90 GTP**) vận hành ổn định trong giới hạn **512 MiB RAM**, cùng trợ lý 3D **T-412** (60 bài học tương tác + tháp 40 tầng Today Challenge).  
Repo công khai này trình bày kiến trúc hệ thống, các bài toán production thực tế đã giải quyết và **4 module mã nguồn mẫu có thể chạy `npm test` trực tiếp** (Node.js 20+, không cần cài thêm package). Full source production được giữ private để bảo vệ sản phẩm live và có thể trình bày trực tiếp qua screen-share khi phỏng vấn kỹ thuật.

---

## System Overview & Verified Production Metrics

| Dimension | Production Specification |
| :--- | :--- |
| **Live Platform** | [https://tabletopvn.click](https://tabletopvn.click) (VI / EN bilingual, Mobile & Desktop) |
| **Game Catalog** | **12+ real-time multiplayer games** (Chess, Xiangqi, Shogi, Go/Weiqi, Gomoku, Tiến Lên, Ludo, Monopoly, Exploding Kittens, Nemesis Protocol, PolyBlocks, Chrono Wars, Đăng Tiên Kỳ) |
| **Frontend Stack** | React 19, Vite 8, Tailwind CSS 4, Three.js (`0.186`), Framer Motion, Socket.IO Client, Web Audio API |
| **Backend Stack** | Node.js 20+, Express 5, Socket.IO 4, Upstash Redis REST (atomic Lua leases), Render + Northflank |
| **AI Engines** | **Stockfish 19** (Chess), **Pikafish NNUE** (Xiangqi), **YaneuraOu V9.00 + Suisho5** (Shogi), **Pachi 12.90 GTP** (Go/Weiqi) |
| **Interactive Mentor (T-412)** | Three.js 3D animated assistant · **60 guided lessons** · **40 Today Challenge tower floors** (Chess, Xiangqi, Shogi, 19×19 Go) |
| **Automated Test Coverage** | **65 frontend Vitest suites (574 tests)** + **46 backend `node --test` suites** + automated FE↔BE engine parity check |

---

## High-Level Architecture

```mermaid
flowchart LR
  subgraph Client["Frontend (Vercel Edge · Strict CSP)"]
    UI["React 19 + Vite 8 + Tailwind 4"]
    Three["Three.js 3D Starship, Chess Fantasy & T-412 Mentor"]
    SharedFE["Deterministic Game Engines (Practice & Validation)"]
  end

  subgraph Edge["Realtime Layer"]
    WS["Socket.IO 4 (Authoritative Events & Private-Hand Filtering)"]
  end

  subgraph Backend["Game Server (Render Primary + Northflank Failover · 512 MiB)"]
    Core["Express 5 + Authoritative Room State"]
    Life["Lifecycle Manager & 90s Handoff Watchdog"]
    Mem["cgroup v2 Memory & Native PID RSS Sampler"]
    subgraph AI["Mutually Exclusive Native / WASM AI Pool"]
      SF["Stockfish 19 (Chess)"]
      PF["Pikafish NNUE (Xiangqi)"]
      YO["YaneuraOu + Suisho5 (Shogi)"]
      PC["Pachi 12.90 GTP (Go/Weiqi)"]
    end
  end

  subgraph Store["State Persistence"]
    Redis["Upstash Redis REST (Atomic Lua Lease & Handoff)"]
  end

  UI <--> WS
  Three --- UI
  SharedFE --- UI
  WS <--> Core
  Core <--> AI
  Core <--> Life
  Core --> Mem
  Life <--> Redis
```

---

## Engineering Case Studies

### 1. Running 4 Grandmaster AI Engines Inside a 512 MiB RAM Budget
- **Problem:** Hosting Stockfish 19, Pikafish NNUE, YaneuraOu NNUE, and Pachi 12.90 GTP simultaneously on a 512 MiB cloud container causes instant OOM kills if multiple native processes stay resident.
- **Solution:**
  - Bounded native engine footprints (`Threads=1`, `USI_Hash=16 MiB` for YaneuraOu, `max_tree_size=24` / `--nodcnn` for Pachi).
  - Enforced mutual-exclusion process scheduling & idle teardown so heavy native processes never stack simultaneously.
  - Built a zero-dependency Linux **`cgroup v2` / `cgroup v1` memory & child-PID RSS sampler** ([samples/resourceMetrics.js](samples/resourceMetrics.js)) that logs real container headroom (`memoryUsedMiB`, `memoryLimitMiB`, `memoryPeakMiB`, native child RSS) without spawning shell subprocesses.

### 2. Multi-Cloud Zero-Overlap Failover with Atomic Redis Leases
- **Problem:** Running both a Render primary instance and a Northflank standby/failover instance against a shared Upstash Redis namespace caused cross-platform lease collisions (`handoff` signals retiring the wrong host and leaving a node stuck in `draining: true`).
- **Solution:**
  - Implemented **environment-aware namespace isolation** (`resolveCheckpointKey` in [samples/checkpoints.js](samples/checkpoints.js)) that scopes Northflank keys automatically (`:nf`) when sharing a Redis cluster.
  - Coordinated single-writer ownership via **atomic Redis Lua scripts** (`SET NX PX`, lease renewal with `v2:` handoff detection, and owner-checked `DEL`).
  - Added a **90-second handoff drain watchdog** in [samples/lifecycle.js](samples/lifecycle.js) so an instance that hands off its lease without receiving a platform `SIGTERM` exits cleanly instead of remaining permanently wedged.

### 3. Strict CSP Security & 3D WebGL Performance
- **Problem:** Production runs under a strict Vercel Content Security Policy (`script-src 'self'` with **no** `'wasm-unsafe-eval'`), which breaks typical Draco/Meshopt WASM 3D decoders.
- **Solution:**
  - Standardized 3D `.glb` assets on pure **`KHR_mesh_quantization`** (zero WASM decoders on the client).
  - Kept 3D lobby & mentor scenes GPU-friendly with explicit geometry/material disposal, idle suspension, and `prefers-reduced-motion` compliance.

### 4. Shared Deterministic FE↔BE Engines & 600+ Automated Tests
- **Problem:** Client-side practice/tutorial boards (60 guided lessons + 40 Today Challenge floors) must obey the exact same rules as the authoritative multiplayer server.
- **Solution:**
  - Authored zero-DOM, zero-framework deterministic rule engines (see [samples/weiqi-engine.js](samples/weiqi-engine.js) for full 9×9/13×13/19×19 Go rules including liberties, captures, no-suicide, simple Ko, positional Superko, and Japanese/Chinese scoring).
  - Verified FE↔BE parity automatically via `npm run check:server` alongside **574 frontend Vitest tests** and **46 backend `node --test` suites**.

---

## Included Runnable Code Samples

| File | What It Demonstrates |
| :--- | :--- |
| [samples/weiqi-engine.js](samples/weiqi-engine.js) | Complete authoritative Weiqi (Go) rules engine (9×9, 13×13, 19×19, Ko/Superko, territory scoring, zero dependencies) |
| [samples/checkpoints.js](samples/checkpoints.js) | Upstash Redis REST client with atomic Lua lease acquisition, renewal, `v2:` handoff protocol, and multi-cloud namespace isolation |
| [samples/lifecycle.js](samples/lifecycle.js) | Graceful server shutdown & checkpoint handoff orchestration with 90s drain watchdog |
| [samples/resourceMetrics.js](samples/resourceMetrics.js) | Linux `cgroup v2`/`v1` memory & native child-process RSS telemetry without external dependencies |
| [tests/showcase.test.mjs](tests/showcase.test.mjs) | Automated `node --test` verification suite covering all 4 modules |

### Run Tests Locally

Requires **Node.js 20+** (zero `npm install` needed):

```bash
npm test
```

---

## Engineering Workflow

This platform was architected, specified, reviewed, and deployed solo using a disciplined **AI-assisted engineering workflow** — leveraging coding agents for rapid implementation, test authoring, and production debugging while maintaining strict human ownership over system architecture, security boundaries (CSP, anti-cheat), and automated verification gates (`eslint`, `vitest`, `node --test`, production builds).

---

## License

The sample modules and documentation in this showcase repository are licensed under the [MIT License](LICENSE). Full commercial game assets, custom artwork, and private deployment configurations remain private.
