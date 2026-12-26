import { createFormat, resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { useCallback, useContext, useState, type ComponentType } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { TellContext, type QuestionForm, type QuestionShape, type QuestionSign, type Tell } from '@/components/ui/Dialog/question-form';
import { TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { themeTypes } from '../templates/template-names';
import { useThemeScope } from '../templates/theme-scope';
import type { MessageProps } from '../theme-box';
import { WindowTitleContext } from '../workspace/window-title';
import { createPictures, type Icons } from './pictures';
import { BodyPlace } from '../workspace/window-parts';
import './question.css';

type Words = Record<'title' | 'text', Record<string, string>>;

const boxOf = (sign: QuestionSign) => ({ 'question.sign': sign, 'question.icon': `message.${sign}` });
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
  icons = {},
}: {
  shape: QuestionShape;
  nodes?: readonly TemplateNode[] | undefined;
  asset: TemplateHost['asset'];
  icons?: Icons;
}): QuestionForm {
  if (!nodes) return { shape };
  const picture = createPictures(icons, asset);

  function Around({ words, danger, sign, answers }: { words: Words; danger: boolean; sign: QuestionSign; answers: HTMLElement }) {
    const from = useContext(WindowTitleContext);
    const values = {
      'question.title': Object.values(words.title).join(' '),
      'question.text': Object.values(words.text).join(' ') || undefined,
      'question.from': from || undefined,
      'question.danger': danger,
      ...boxOf(sign),
    };
    const view = resolveTemplate(nodes ?? [], useThemeScope(nodes ?? [], { values }), useFormat());
    return (
      <TemplateView
        nodes={view}
        host={{ asset, picture, press: () => undefined, slot: ({ name }) => (name === 'answers' ? <BodyPlace body={answers} /> : null) }}
      />
    );
  }

  return {
    shape,
    Template: function Question({ danger, sign, children }) {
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
            <Around words={words} danger={danger} sign={sign} answers={answers} />
          </ErrorBoundary>
          {/* The answers are drawn beside the template, so that nothing in it can take away what somebody chose. */}
          {createPortal(<TellContext.Provider value={broken ? null : tell}>{children}</TellContext.Provider>, answers)}
        </>
      );
    },
  };
}

/** question.html around something Orbis says in place of a page. Nobody may be signed in there, so it knows nothing else. */
export function createMessage({ nodes, asset, icons = {} }: { nodes: readonly TemplateNode[]; asset: TemplateHost['asset']; icons?: Icons }) {
  const picture = createPictures(icons, asset);
  const Message: ComponentType<MessageProps> = ({ title, text, children }) => {
    const [answers] = useState(newAnswers);
    const [format] = useState(() => createFormat({ hour12: false }));
    const values = { 'question.title': title, ...(text && { 'question.text': text }), ...boxOf('warning') };
    const view = resolveTemplate(nodes, { types: themeTypes, lists: {}, values }, format);
    return (
      <>
        <TemplateView
          nodes={view}
          host={{ asset, picture, press: () => undefined, slot: ({ name }) => (name === 'answers' ? <BodyPlace body={answers} /> : null) }}
        />
        {createPortal(children, answers)}
      </>
    );
  };
  return Message;
}
