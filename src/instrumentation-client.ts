import { initBotId } from "botid/client/core";

// Attaches the proof that checkBotId() verifies in the chat route. Both must list the same path.
initBotId({ protect: [{ path: "/api/chat", method: "POST" }] });
