# LifeOS Hub

One always-on AI assistant on a private server, with every device as a window onto the same conversation.

I run a personal AI harness called [LifeOS](https://github.com/danielmiessler/LifeOS), an open source project by Daniel Miessler that I have customized heavily for my own use. It used to exist only while a terminal session was open on one Mac, and every new session on a phone or another machine started cold. The hub fixes that. The thread, the memory and the work live on a small server I own, and my devices attach to it. The assistant is called Sentinel.

<p>
  <img src="docs/screens/feed-approval-dark.png" width="260" alt="The feed with an approval card waiting">
  <img src="docs/screens/your-call.png" width="260" alt="A question card with three choices">
  <img src="docs/screens/quiet.png" width="260" alt="The feed when nothing needs attention">
</p>

## What it gives me

**One conversation everywhere.** Start a thought on the phone, finish it on the laptop. The hub owns the thread, so every device sees the same history and continues it.

**Nothing is lost when a screen closes.** A reply keeps being written after the phone locks and is waiting, complete, when the app opens again.

**Work carries on without a laptop.** Workers, schedules and the conversation keep running while the Mac sleeps.

**No re-explaining.** The assistant runs with the same identity, goals, projects and memory as it has in the terminal.

**Talk or type.** Hold to speak on the phone, and the reply can be spoken back.

**Nothing risky happens without a tap.** Any gated action arrives as an approval card that shows the exact action. It runs only after I approve it. Actions that only read are approved automatically and still go on the record.

**Private by construction.** The hub is reachable only over my own Tailscale network. There is no public port.

**A quiet interface.** The app opens to a short feed of only what needs me, a glance at what is running in the background, and the task in hand. There is very little else, on purpose: as the model holds more of the context, the interface should recede.

**Owned, not rented.** One small Linux server, about $7 a month. No third-party service holds the thread.

## How it works

```
 phone web app ─┐
 native app ────┼──▶ the door ──▶ one thread (append-only log on the hub)
 any browser ───┘        │
                         ├──▶ Sentinel, run headless with the full harness
                         ├──▶ approvals: a card per gated action, signed on the device
                         └──▶ memory keeper: the only process that commits memory
```

- **The door** (`door/`) is the single service every client talks to. It checks that the caller is my own device on my private network, runs the assistant, streams the reply, and holds any gated tool call until a card is answered.
- **One thread** is owned by the hub, never by a device. Every message and reply is appended to a log, so a device that connects later sees the whole conversation.
- **Approvals** (`door/approvals.ts`, `door/risk.ts`, `door/autoapprove.ts`) label each action by risk in plain words, show the exact text, expire, and are signed with a passkey (Face ID or Touch ID) on the device, so a card cannot be answered by anything but my own hardware.
- **The web app** (`app/`) is a dependency-free TypeScript client served by the door and added to the phone's home screen.
- **The native app** (`native/`) is one SwiftUI codebase for iPhone, iPad and Mac. It speaks to the same door, so it is a second window on the same thread.
- **Memory** (`memory/`) makes the hub the single committer of the assistant's memory. Other machines send snapshots through a mailbox branch after two secret scanners pass them, and one keeper process on the hub is the only thing that writes the record.

## Status

This is a working personal system, built in the open as it goes. Each feature is tracked against written criteria that are ticked only when verified. As of 2026-12-08, 107 of 254 are met.

| Part | Criteria met |
|---|---|
| The door | 11 of 12 |
| One thread across devices | 6 of 8 |
| Phone web app | 6 of 10 |
| Approval cards | 6 of 7 |
| The feed | 3 of 5 |
| Training log | 6 of 9 |
| Memory on the hub | 16 of 34 |
| Glance board | 0 of 4 |
| Self-editing interface | 0 of 5 |
| Native app (iPhone, iPad, Mac) | 0 of 91: the code and its tests are here, no criterion is signed off yet |

## What it is not

It is not a team of role-playing agents to manage, a public service, or a product. It is one assistant with one memory, made continuous. Work for my employer is kept off the hub, and new memory lines that name the employer are held back before they reach it.

## Layout

| Folder | Holds |
|---|---|
| `door/` | The one service every client talks to: identity checks, the thread, approvals, risk labels, the feed |
| `app/` | The phone web app |
| `native/` | The SwiftUI app for iPhone, iPad and Mac, with its package, tests and tools |
| `memory/` | The keeper, the snapshot window, scans, backup and rollback |
| `prompt/` | The prompt the assistant runs with on the hub |
| `cli/` | The `hub` command |
| `deploy/` | Build and deploy scripts |
| `tools/` | Training push and demo helpers |
| `test/` | The test suite |

## Running the tests

```
bun test
```

Run one file at a time with `bun test test/<name>.test.ts`. In this public copy, checked on 2026-12-08:

- 38 of the 41 test files pass.
- `test/cutover.test.ts` has one failing test, because it reads a planning file that is not in this copy.
- `test/memory.test.ts` and `test/window.test.ts` did not finish within five minutes here and are unverified in this copy. They run two secret scanners over temporary repositories.

Tests that need the live hub are in `test/live.ts` and are not part of `bun test`.

## About this copy

This repository is an export of the hub folder from my private LifeOS repository. Hostnames, addresses and names tied to my work are replaced with placeholders, and the planning notes, security notes and audits are left out. Comments cite criteria by number (`ISC-…`) and files such as `ISA.md` or `SECURITY.md`; those live in the private repository. It will not deploy as is: it expects my server, my network and my harness.

I designed it and directed AI coding agents to build it.
