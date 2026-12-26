import { enterBackupMutation } from '@/common/backup-maintenance';
import { HttpException } from '@nestjs/common';
import type { Plan } from '../agent-access/agent-effects';
import { ToolError } from '../agent-access/agent-input';
import type { ThemePublishingService } from '../themes/theme-publishing.service';
import type { UserRepository } from '../user/user.repository';
import type { SavedConversation } from './assistant-store';

function explain(error: unknown): never {
  if (error instanceof HttpException) throw new ToolError(error.message);
  throw error;
}

export async function publicationFor(
  publishing: ThemePublishingService,
  users: UserRepository,
  conversation: SavedConversation,
  input: Record<string, unknown>,
) {
  const owner = await users.getFirstOperator();
  if (!owner || owner.id !== conversation.userId) throw new ToolError('Only the owner can publish themes.');
  const id = String(input.id);
  const wish = {
    version: input.version === 'installed' ? ('installed' as const) : ('draft' as const),
    notes: typeof input.notes === 'string' ? input.notes : undefined,
  };
  const theme = await publishing.preview(id, wish, owner.username, owner.id).catch(explain);
  if (
    !conversation.messages.some((message) =>
      message.parts.some((part) => part.type === 'draft' && part.kind === 'theme' && part.id === id && part.digest === theme.sourceDigest),
    )
  )
    throw new ToolError('Only publish a theme saved in this conversation.');
  if (theme.problems[0]) throw new ToolError(theme.problems[0]);
  if (theme.found.length) throw new ToolError('Review possible personal information in Themes before publishing.');
  const plan: Plan = {
    targets: [],
    seen: theme.digest,
    effects: [
      { label: 'Version', value: theme.version },
      { label: 'Author', value: theme.publisher.name },
      { label: 'Licence', value: theme.licence },
      { label: 'Public files', value: theme.files.map((file) => file.name).join(', ') },
      { label: 'Release notes', value: theme.notes || 'None' },
      {
        label: 'Submission',
        value: theme.login
          ? `Post the signed theme in a gist and a public store issue as @${theme.login}. Anyone can download it before review.`
          : theme.github
            ? 'Save a signed ZIP here. You can attach it to a public GitHub issue yourself.'
            : 'Submit the signed theme to the store for review.',
      },
    ],
  };
  const send = async () => {
    const release = enterBackupMutation('publishing a theme');
    if (!release) throw new ToolError('Orbis is finishing another change. Try again shortly.');
    const result = await publishing.publish(id, wish, { digest: theme.digest }, owner.username, owner.id).finally(release).catch(explain);
    if (result.problem && !result.submission) throw new ToolError(result.problem);
    if (result.issue) return `Submitted for review. ${result.issue.url}`;
    if (result.submission)
      return `${result.problem ?? 'ZIP ready.'} Download ${result.submission.download} and attach it at ${result.submission.submit}`;
    return 'Submitted for review.';
  };
  return { plan, subject: { name: theme.name }, send };
}
