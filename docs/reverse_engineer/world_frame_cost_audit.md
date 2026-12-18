# World frame cost audit — PMC HQ interior vs outdoors, v1.0 cracked, 2026-12-04

Why the same session runs ~65 fps inside the PMC HQ and ~24 fps on the lawn outside it: which jobs
grow, what each one is waiting on or computing, and what a fix to each would have to change. Two
captures taken back to back in one game session, at one sampler rate, with nothing else changed.
Numbers are measured from those captures unless marked **lead** (reasoned from code or an earlier
capture, not measured here).

## Identity

| what | value |
|---|---|
| sessions | `output/profiler/captures/20261204-115903.{tracy,samples}` — PMC HQ interior, player at (3794.0, 450.8, −3911.0), 2,056 frames, 31.7 s |
| | `output/profiler/captures/20261204-120042.{tracy,samples}` — outdoors after `_MODULES.wifpmcinterior.Exit(1)`, player at (2635.5, −13.8, −1000.1), 760 frames, 31.7 s |
| exe | `958eb22776067c2dbb7d684e472c5045d419ec0ecfb49bfea7d23fcf4a83f115` = `v10-cracked-pmcbb`, code 1.0 → Ghidra image `pc-v10`; every address below is pc-v10 |
| profiler | `mercs2_profiler.asi` `8691d72a615a5cdaf9c42c8aaa46bb12e7cd12e82e764ad0e44529f920519386`, `sample_rate_hz = 150` (4,752 ticks per session), `job_workers = 2`, `route_jobtypes =` (none routed), `cells_shadow = off` (job 17 runs the Rust port) |
| other ASIs | `lua_bridge`, `windowed_mode`. **Not** loaded: `unofficial_patch`, `multiplayer_restored` |
| platform | Wine (CrossOver 23.7, wined3d) on macOS, x86 under Rosetta. Absolute milliseconds are inflated by both; the split between scenes is what this file is for |
| conditions | player standing still, no input, 30 s settle before each capture; the profiler overlay is drawn in both (no switch turns it off) |

## The frame

| | interior | outdoors | change |
|---|---|---|---|
| `RunFrame`, ms/frame | 15.15 | 41.52 | +26.36 |
| draw packets/frame (overlay counter) | ~1,140 | ~2,960 | ×2.6 |
| shader-constant bytes/frame (overlay counter) | ~4.8 K | ~46 K | ×9.7 |

Tracy zone totals per frame. These are **inclusive** and the chain zones contain waits, so they are
not self time; the sections below separate the two.

| zone | interior | outdoors | calls/frame interior → outdoors |
|---|---|---|---|
| job 10 `0xcb414134` RenderUpdateJob | 1.08 | 13.17 | 1 → 1 |
| job 21 `0x84f0d9c6` particle integrator | 0.75 | 7.84 | 1 → 1 |
| job 12 `0x5f2080d1` RenderFrameJob | 1.79 | 4.94 | 1 → 1 |
| job 9 `0xf25ac85b` | 2.34 | 3.59 | 2.8 → 50.5 |
| job 15 `0x156bbfa2` | 0.35 | 1.33 | 65 → 114 |
| job 18 `0xa7f731ac` | 0.03 | 0.15 | 2.8 → 52.7 |
| job 11 `0x5d9a2c1a` | 10.54 | 5.98 | 1 → 1 |
| profiler overlay | 6.95 | 0.35 | — |

**Outdoors the frame is two serial halves.** For the first ~13 ms the worker (tid 300, started at
`FUN_00876400`) is blocked inside job 10 while main idles in the job drain; for the remaining ~28 ms
main's own CPU is the bound and the worker idles from ~26 ms on. Main's 12.16 ms/frame "outside game
code" under the drain `FUN_008765cf` is a `Sleep(0)` poll (`0x8766e7`), and on 91.7% of those ticks
the worker is in wined3d under `FUN_00486240`.

**Indoors** the frame ends when the worker's job 11 ends, and most of job 11 is waiting: the submit
routine `FUN_0074a890` holds 9.13 ms/frame of worker samples (Present, then a per-frame event query
spun on `GetData` with `Sleep(0)`), part of it inside the profiler's own overlay on Present.

## 1. The water gradient lock — the outdoor stall on the worker

`FUN_00486240` is called from `RenderUpdateJob`'s body `FUN_0046a3c0` (site `0x46a42c`) when the water
objects (`0xD6AF80`/`0xD6AF84`) exist. When the byte at `+0x608` of its object is set it calls
`IDirect3DTexture9` vtable `+0x4c` / `+0x50` — `LockRect(0, &rect, NULL, 0)` and `UnlockRect(0)` — on
the 256×1 A8R8G8B8 gradient texture `FUN_00485b90` allocates ([`water_code_map.md`](water_code_map.md)),
and copies 0x400 bytes with a BGRA swizzle between them. Flags 0 means no `D3DLOCK_DISCARD` or
`NOOVERWRITE`. Nothing in the function clears `+0x608`.

| measured | interior | outdoors |
|---|---|---|
| worker samples in `FUN_00486240` → wined3d, ms/frame | 0.04 | **12.12** |
| worker samples in `FUN_0074a890` (submit/Present/query), ms/frame | 9.13 | 2.11 |
| job 10 per instance, outdoors | — | p10 11.0, p50 13.1, p90 15.5 ms; 99.1% of 761 instances over 8 ms |

It lands on every frame, not on spikes. The wait **moves** between scenes: indoors the worker waits
for wined3d in Present, outdoors in this lock. Net growth on the critical path from this area is
**+7.4 ms** (main's drain wait 4.75 → 12.16 ms/frame), not job 10's +12.1.

**Lead:** the outdoor water pass of the previous frame still references the texture, so a flags-0
lock forces wined3d to finish that work first. wined3d's command-stream thread (tid 316) is not in
the sampler's set (it only samples threads started in the game image), so where its ~29+ ms/frame
goes is unmeasured.

**Zero frames in flight.** `FUN_0074a890` presents, begins the scene, issues an event query and spins
until the GPU reaches it, every frame. CPU and GPU never overlap across frames, so any GPU-side cost
surfaces as a CPU wait somewhere in the next frame.

## 2. The particle integrator — job 21, serial on main

Chain: `FUN_008780d0` (handler; drains a critical-section-guarded ring of block records) →
`FUN_00878060` → `FUN_00877f10` (kill pass, then a loop grouped by emitter) → **`FUN_00876840`** once
per particle ([`particle_sim_units.md`](particle_sim_units.md)).

| measured | interior | outdoors |
|---|---|---|
| job 21 inclusive (samples, main), ms/frame | 0.51 | 6.79 |
| `FUN_00876840` self, ms/frame | 0.42 | 5.59 |
| FX jobs 19–25 together (zones), ms/frame | 0.87 | ~10.0 |

`FUN_00876840` is 1,678 instructions, 807 of them x87, none packed SSE, with 63 call sites to small
helpers (`FUN_00401780` is a three-float x87 copy, 0.83 ms/frame of it under the integrator). The
worker is 99.6% idle while main integrates. The global live-particle count is `*(int*)0x0158346C`
(matched exactly against a mid-mission memory dump: 2,493); a dump ~12 m from this spot held ~5,350.
Job 22 also grows per call, 2.4 → 619 µs, for a reason not read.

## 3. Animation — why jobs 9, 15 and 18 run 18× as often

Outdoors ~50 animated characters are active against ~3 inside.

- **Job 9** = AnimCpuSampleJob, one call per skeleton, fed one-for-one by job 8 (AnimCpuUpdateJob).
  3.59 ms/frame outdoors; ~2.0 of it is a single heavy skeleton per frame (**lead:** the player).
  The engine's `AnimCpuCap` budget (gate byte `0x0117605F`, thresholds 4.0 and 1.0) reads 0 in our
  dumps — **lead:** off in these captures.
- **Job 18** = the physical-link solve; its count tracks job 9 within +2, 94% of calls do nothing,
  0.15 ms/frame.
- **Job 15** calls one render object's virtual per job. Its 61–62 cheap calls per frame are constant
  in both scenes, so the 65 → 114 jump is **lead:** ~50 skinned characters each building a bone
  palette with D3DX calls, 1.06 ms/frame.

Dispatch overhead is ~0.1 µs per job: batching small jobs gains nothing.

## 4. Scene passes — job 12, on the worker, off the critical path

Job 12 runs on the worker with no child zones (job 17 runs on main and does not nest in it here).
`FUN_00466d40` is ~96% game code. Per pass, interior → outdoors, ms/frame: visibility tree walk
(`0x466de2` → `0x4a3d50`) 0.01 → 0.87; z/opaque plus occlusion-query proxies (`FUN_00468e40`)
0.31 → 0.78; sorted-element prep (`FUN_00493d50`) 0.10 → 0.66; shadow classify of every caster each
frame 0.34 → 0.57; water reflection (`FUN_004677d0`) 0.00 → 0.36; the four shadow cascades
0.04 → 0.32. The x87 sqrt helper `FUN_00401740` is 33–39% of the driver's samples.

The engine already issues hardware occlusion queries (bounding-box proxies in `FUN_0046ed10`, draws
gated by `GetData` in `FUN_00468bb0` — the routine the render maps call "RenderFadingTrees", **lead:**
mislabelled) and culls shadow casters per cascade with a per-caster bitmask (the caster count reaches
the cascade loop; the decompile's literal 0 is a decompiler artefact, the disassembly passes it).

Submission per packet, measured: ~1.6 µs to build (job 12), ~1.2 µs to walk and submit (job 11), of
which ~0.16 µs is game code; one `DrawIndexedPrimitive` per packet. State is sorted by depth, not by
shader, and dirty-checked.

## 5. Main-thread costs that do not depend on the scene

| ms/frame | what |
|---|---|
| 3.2 → 3.5 | SecuROM VM dispatcher `FUN_02a30036` (+ `thunk_FUN_02a30028`), almost all the ray-cast constructor under `FUN_00415670`, flat across scenes. On v1.1 that constructor is native code (memory note `v10-ray-cast-ctor-runs-in-securom-vm`); the fix pack's BUG-018 native hook measured 4.1 → 0.30 ms in an earlier capture (**lead** for this exe) |
| ~2.5 | x87 helpers `FUN_00401740` (sqrt) 1.46 and `FUN_00401780` (vec3 copy) 1.01 on main, plus ~1.6 on the worker; main's sqrt time is quaternion normalising (`FUN_00435030`), not particles |
| ~2.2 | d3dx9 |
| +1.5 | Havok self time growth (broadphase `hkp3AxisSweep`, narrowphase, MOPP) |
| < 0.15 | Lua |

## 6. The PDA hitch

A PDA toggle costs one ~100 ms frame (capture `20261204-114042`, four toggles at t = 5.06, 7.09,
9.02, 13.90 s; job 12 ~80 ms in each). Every spike sample has the worker in job 12's per-viewport
post-phase UI callback (`0x0062E700` → `FUN_0062ef00`), inside Scaleform `GFxMovieRoot::Display` →
the re-tessellate guard `FUN_007f3a70` → GTessellator `FUN_00819590`, while main is in Scaleform
mouse hit-testing building stroke geometry; `FUN_00466d40` appears in no spike sample. **Lead** —
that capture sampled at 25 Hz (8 samples per thread across the four spikes), but all four agree.

## Where the time could come back

Each candidate names the hook site and what it would change. None is built.

| # | candidate | where | outdoor saving |
|---|---|---|---|
| 1 | Skip the gradient lock when the 1 KB source is unchanged, **and** replace the per-frame query drain with a 2–3 deep event-query ring so the CPU can run a frame ahead. One change: the lock skip alone moves the wait to Present | exe patch: detour `FUN_00486240` and `FUN_0074a890` | 0–12 ms, **lead** — decided by sampling wined3d's tid 316 |
| 2 | Port the particle step to SSE/SoA and swap job 21's handler the way job 17's was swapped (the job-17 port is 6.8× cheaper per call, [`perf_baseline_v11_20261026.md`](perf_baseline_v11_20261026.md)); not bit-identical to x87, so a tolerance has to be chosen | exe patch: handler-table swap | ~5–6.5 ms, **lead** |
| 3 | Run a second particle consumer on the idle worker (the largest block in a dump from this spot is 40% of all particles). Blocked on two reads: who sets the countdown at `slot+0x58`, and where per-CPU alive flags merge into `0x0140A5F8` | exe patch: route job 21 | ~3 ms, **lead** |
| 4 | Remove the SecuROM ray constructor (BUG-018's native hook, or v1.1 code) | fix pack | ~3 ms in every scene, **lead** for this exe |
| 5 | SSE replacements for the x87 sqrt/copy helpers | exe patch: detour the helpers or their hot callers | ~2.5 main + ~1.6 worker, **lead** (Rosetta's x87 cost is not separated from the sampler's bias) |
| 6 | Route jobs 5, 15 and 31 to the extra workers. **None is cleared yet** ([`job_routing_safety_audit.md`](job_routing_safety_audit.md), read on v1.1): job 5 has three open items, among them that a worker must run the engine's per-thread attach `0x008912F0` first or the job faults; job 15 needs an index-disjointness proof; job 31 is the cleanest shape but small. Routing job 17 saves nothing because it sits inside job 10's stall | profiler `route_jobtypes`, after the v1.0 reads close those items | at most the three jobs' 4.5 ms/frame outdoors less what still serializes, **lead** |
| 7 | Job 15's per-bone D3DX palette build in SSE | exe patch | ~0.8–1.0 ms, **lead** |
| 8 | Keep the PDA movie's tessellated shapes resident (pre-warm) | exe patch or Lua | the ~75 ms one-frame hitch, **lead** |

Engines since 2008 handle the same costs with: several frames of CPU/GPU latency and ring-buffered
dynamic resources instead of synchronous locks; SoA particle data integrated with SIMD or on the GPU;
work-stealing job systems sized to the core count instead of one worker; SSE math throughout; and
shader-sorted, instanced submission (D3D9 instancing via `SetStreamSourceFreq` is available on this
API — whether the game ever passes a value other than 1 is unread). The pipelining and job-system
redesign belong to the reimplementation; candidates 1–8 are the parts reachable from a retail patch.

## Open questions that need a live capture

- Sample wined3d's command-stream thread (tid 316): the sampler only takes threads started in the game image.
- A/B candidate 1 at the same spot, to see where the stall moves.
- Is CSMT on in the Wine prefix; and a DXVK capture at the same spot.
- Plot `*(int*)0x0158346C` per frame; log skeleton and bone count at job 9 entry.
- Why job 22's per-call cost grows 250×; which job owns `FUN_00435030`'s sqrt time.
- Caps bit 4 at `[[0x01176288]+0x5e4]`: if clear, the occlusion proxies are drawn but never read.
- An interior capture with the overlay off (needs a profiler change).
- The PDA hitch at ≥ 500 Hz, or with Tracy zones on the Scaleform functions.
