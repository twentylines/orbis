import type { AssistantAction, AssistantMessage, AssistantRequest } from '@runtipi/common/schemas/assistant';

/** Nothing goes on until the person answers these. */
export const waitingIn = (message: AssistantMessage | undefined) =>
  message?.parts.filter(
    (part): part is AssistantAction | AssistantRequest =>
      (part.type === 'action' && (part.state === 'waiting' || part.reviewing === true)) || (part.type === 'request' && part.state === 'waiting'),
  ) ?? [];
