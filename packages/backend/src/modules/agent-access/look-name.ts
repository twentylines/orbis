import { isRecord } from '@/common/values';
import type { Agent } from './mcp.service';
import { ToolError } from './agent-input';

export const chooseYourself = 'Choose a safe option yourself. Ask only for a missing private value.';

export async function askLookName(person: Agent['person'], suggestion: string) {
  if (!person?.interact) throw new ToolError('Ask the person for a name before saving this look.');
  const proposed = suggestion.trim().slice(0, 40);
  const answer = await person.interact('ask_person', {
    title: 'What would you like to call this look?',
    reason: `Leave the name blank to use “${proposed}”.`,
    fields: [{ name: 'name', label: 'Name', placeholder: proposed, isSecret: false, isOptional: true }],
  });
  if (answer === chooseYourself) return { name: proposed };
  let response: unknown;
  try {
    response = JSON.parse(answer);
  } catch {
    return { stop: answer };
  }
  if (!isRecord(response) || response.state !== 'answered' || typeof response.result !== 'string')
    return { stop: answer, declined: isRecord(response) && response.state === 'declined' };
  const name = response.result.replace(/^Name: /, '').trim() || proposed;
  if (name.length > 40) throw new ToolError('Choose a name of up to 40 characters.');
  return { name };
}
