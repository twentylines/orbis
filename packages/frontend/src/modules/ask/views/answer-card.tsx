import type { AssistantView } from '@runtipi/common/schemas/assistant';
import type { AnswerKind } from '@runtipi/common/schemas/theme/answer-kinds';
import type { AnswerView } from '@runtipi/common/schemas/theme/answer-view';
import type { ComponentType } from 'react';
import { Grow } from '@/components/ui/Grow/Grow';
import { useTemplateActions } from '@/modules/widgets/template-actions';
import { Addresses, Apps, Backups, Changes, Facts, type KindProps, Ranking, Server, Storage } from './kinds';
import { dataOf } from './view-data';
import { pendingData } from './pending';
import './views.css';

const drawn: Record<AnswerKind, ComponentType<KindProps & { icon: string }>> = {
  storage: Storage,
  bars: Ranking,
  apps: Apps,
  addresses: Addresses,
  backups: Backups,
  changes: Changes,
  facts: Facts,
  server: Server,
};
export const isKnown = ({ kind }: AnswerView) => kind !== undefined && Object.hasOwn(drawn, kind);

/** An answer about this server in the look of Orbis. The same element shows it before and after its numbers arrive. */
export function AnswerCard({ part, onReply }: { part: AssistantView; onReply: (text: string) => void }) {
  const { press, question } = useTemplateActions();
  const { title, view, isPending } = part;
  const { kind, icon = 'chart' } = view;
  if (!kind) return null;
  const Kind = drawn[kind];
  return (
    <section className="answer-view" aria-label={title} aria-busy={isPending} data-pending={isPending}>
      {isPending ? <output className="visually-hidden">{`Reading ${title.toLowerCase()}`}</output> : null}
      <Grow step="">
        <div inert={isPending} aria-hidden={isPending}>
          <Kind
            title={title}
            icon={icon}
            data={dataOf(isPending ? pendingData(kind, view.values['own.only']) : view)}
            press={press}
            onReply={onReply}
          />
        </div>
      </Grow>
      {question}
    </section>
  );
}
