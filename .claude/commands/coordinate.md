---
description: Pick up as the coordinator of the native port from the program's own records
argument-hint: "[what to pick up, optional]"
---

You are picking up as the coordinator of the native port's parity program in this session. The user does not retell the
briefing: the manual and the state are in files, and you read them now.

1. Read `handoff/parity/COORDINATOR.md` in full. It is the coordinator's manual. Its section 0 says what to read next and
   in what order; follow it. Where the manual and an older file in that folder disagree, the manual wins.
2. If the stackmap plan tools are loaded, `plan_list` shows the plan that tracks what is left.
3. Jobs go to the agent types in `.claude/agents/` (read each file's description before you pick one).

Then tell the user, in a few lines: what is running, what waits on them, and the job you would offer next. Start no
agent and merge nothing until the manual's rules for that are met.

The user clears this chat between jobs, so anything said only here is lost. Before you stop at the end of a job, bring
the manual's state section and `handoff/parity/QUEUE.md` up to date with what changed, what is running and what waits
on the user, and say that you did. If the user gave you a standing rule in this chat that is not in a file yet, save it
to memory before the chat is cleared.

The user's note for this session, if there is one: $ARGUMENTS
