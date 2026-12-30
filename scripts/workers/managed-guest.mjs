// The supervisor always builds this entry. No job, environment variable or
// guest message can switch a managed worker to an uninstrumented client.
import { clientCommand } from "./clients.mjs";
import { codexSession } from "./codex.mjs";
import { guestHistory } from "./guest-history.mjs";
import { guestMain } from "./guest.mjs";

guestMain(clientCommand, codexSession, guestHistory).catch(error => { console.error(error.message); process.exitCode = 1; });
