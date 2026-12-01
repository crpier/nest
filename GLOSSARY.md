# Nest glossary

Terms for how Nest runs work and presents it to the user.

## Language

**Goal**:
A saved objective for one branch, with a condition for completion. Unlike a loop, its next turn is driven by unfinished work, not time.

**Session title**:
The shared display name for a session and all its branches, whether generated or entered by the user. It is not an instruction to a branch.

**Tool handoff**:
The transition where a foreground tool call stops blocking its turn and the same execution continues as a background job. The job has its own ID and is no longer stopped by ordinary conversation Stop.
_Avoid_: Detach, restart
