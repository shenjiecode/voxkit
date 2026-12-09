import { registerTideInterviewTools } from "@bitbay-agents/opc-interview";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI): Promise<void> {
  registerTideInterviewTools(pi);
}
