// In-repository library entry points; process internals are not part of this surface.
export { openNest } from "./backend.ts";
export type { NestOptions } from "./backend.ts";
export type { BranchPrompt } from "./branch-admission.ts";
export { connectChatGPT } from "./chatgpt-auth.ts";
export { startDaemon } from "./daemon.ts";
export { SkillRequestError } from "./workspace-guidance.ts";
