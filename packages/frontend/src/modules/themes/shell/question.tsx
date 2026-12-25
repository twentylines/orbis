import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { useCallback, useContext, useState } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { TellContext, type QuestionForm, type QuestionShape, type Tell } from '@/components/ui/Dialog/question-form';
import { TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { useThemeScope } from '../templates/theme-scope';
import { WindowTitleContext } from '../workspace/window-page';
import { BodyPlace } from '../workspace/window-parts';
import './question.css';

type Words = Record<'title' | 'text', Record<string, string>>;

const newAnswers = () => {
  const answers = document.createElement('div');
  answers.className = 'question-place';
  return answers;
};
/** Decides how Orbis asks, and turns question.html into what stands around the answers. */
export function createQuestionForm({
  shape,
  nodes,
  asset,
}: {
  shape: QuestionShape;
  nodes?: readonly TemplateNode[] | undefined;
  asset: TemplateHost['asset'];
}): QuestionForm {
  if (!nodes) return { shape };

  function Around({ words, danger, answers }: { words: Words; danger: boolean; answers: HTMLElement }) {
    const from = useContext(WindowTitleContext);
    const values = {
      'question.title': Object.values(words.title).join(' '),
      'question.text': Object.values(words.text).join(' ') || undefined,
      'question.from': from || undefined,
      'question.danger': danger,
    };
    const view = resolveTemplate(nodes ?? [], useThemeScope(nodes ?? [], { values }), useFormat());
    return (
      <TemplateView
        nodes={view}
        host={{ asset, press: () => undefined, slot: ({ name }) => (name === 'answers' ? <BodyPlace body={answers} /> : null) }}
      />
    );
  }

  return {
    shape,
    Template: function Question({ danger, children }) {
      const [answers] = useState(newAnswers);
      const [words, setWords] = useState<Words>({ title: {}, text: {} });
      const [broken, setBroken] = useState(false);
      const tell = useCallback<Tell>(
        (piece, id, said) =>
          setWords((before) => {
            if ((before[piece][id] ?? null) === said) return before;
            const { [id]: _, ...others } = before[piece];
            return { ...before, [piece]: said === null ? others : { ...before[piece], [id]: said } };
          }),
        [],
      );
      return (
        <>
          <ErrorBoundary
            fallback={<BodyPlace body={answers} />}
            onError={(error) => {
              console.error('The question of this theme broke, so Orbis draws its own.', error);
              setBroken(true);
            }}
          >
            <Around words={words} danger={danger} answers={answers} />
          </ErrorBoundary>
          {/* The answers are drawn beside the template, so that nothing in it can take away what somebody chose. */}
          {createPortal(<TellContext.Provider value={broken ? null : tell}>{children}</TellContext.Provider>, answers)}
        </>
      );
    },
  };
}
