import { json } from '@codemirror/lang-json';
import { checkFolder } from '@runtipi/common/schemas/theme/check';
import { referenceText } from '@runtipi/common/schemas/theme/reference';
import { widgetTypes } from '@runtipi/common/schemas/widget-preview';
import type { WidgetContent } from '@runtipi/common/schemas/widgets';
import { useMutation } from '@tanstack/react-query';
import { EditorView } from '@uiw/react-codemirror';
import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { CodeEditor } from '@/components/code-editor/code-editor';
import { Button } from '@/components/ui/Button';
import { DialogFeedback, DialogFooter, DialogSection } from '@/components/ui/Dialog/Dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs/tabs';
import { decode, encode, saveDraft, type TextFile, textFiles, type WidgetFiles } from './widget-files';
import { WidgetMessages, WidgetPreview } from './widget-preview';

const languages: Partial<Record<TextFile, ReturnType<typeof json>[]>> = { 'widget.json': [json()] };

const reference = referenceText();
const wrapped = [EditorView.lineWrapping];

/** Pictures of a widget that is not saved yet live in the browser alone. */
function useLocalAssets(files: WidgetFiles) {
  const [addresses, setAddresses] = useState(new Map<string, string>());
  useEffect(() => {
    const made = new Map(
      [...files].flatMap(([name, bytes]) => (name.startsWith('assets/') ? [[name, URL.createObjectURL(new Blob([bytes]))] as const] : [])),
    );
    setAddresses(made);
    return () => {
      for (const address of made.values()) URL.revokeObjectURL(address);
    };
  }, [files]);
  return useMemo(() => (path: string) => addresses.get(path), [addresses]);
}

export function WidgetEditor({ initial, onSaved }: { initial: WidgetFiles; onSaved: (id: string, review: boolean) => void }) {
  const [texts, setTexts] = useState(
    () => Object.fromEntries(textFiles.map((name) => [name, decode(initial.get(name))])) as Record<TextFile, string>,
  );
  const [shown, show] = useState('template.html');
  const files = useMemo<WidgetFiles>(() => {
    const next: WidgetFiles = new Map(initial);
    for (const name of textFiles) {
      if (texts[name].trim()) next.set(name, encode(texts[name]));
      else next.delete(name);
    }
    return next;
  }, [initial, texts]);
  const settled = useDeferredValue(files);
  const assets = useLocalAssets(initial);
  const { content, messages, ok } = useMemo(() => {
    const checked = checkFolder(settled);
    const { manifest } = checked;
    const content: WidgetContent | null =
      manifest && 'sizes' in manifest
        ? { manifest, nodes: checked.templates.widget ?? [], css: checked.css, types: widgetTypes(manifest), assets: checked.assets }
        : null;
    return { content, messages: checked.messages, ok: checked.ok };
  }, [settled]);
  const save = useMutation({
    meta: { invalidates: false },
    mutationFn: async (review: boolean) => ({ id: await saveDraft(files), review }),
    onSuccess: ({ id, review }) => onSaved(id, review),
  });
  return (
    <>
      <DialogSection className="widget-editor">
        <Tabs value={shown} onValueChange={show}>
          <TabsList aria-label="Files">
            {textFiles.map((name) => (
              <TabsTrigger key={name} value={name}>
                {name}
              </TabsTrigger>
            ))}
            <TabsTrigger value="reference">Reference</TabsTrigger>
          </TabsList>
          {textFiles.map((name) => (
            <TabsContent key={name} value={name}>
              <CodeEditor
                label={name}
                value={texts[name]}
                {...(languages[name] && { extensions: languages[name] })}
                onChange={(value) => setTexts((current) => ({ ...current, [name]: value }))}
              />
            </TabsContent>
          ))}
          <TabsContent value="reference">
            <CodeEditor label="Reference" value={reference} extensions={wrapped} readOnly />
          </TabsContent>
        </Tabs>
        <section className="widget-editor-result" aria-label="Preview">
          <WidgetMessages messages={messages} />
          {content ? (
            <WidgetPreview content={content} assets={assets} />
          ) : (
            <p className="widget-note">The preview appears when widget.json can be read.</p>
          )}
        </section>
      </DialogSection>
      {save.error ? <DialogFeedback>{save.error.message}</DialogFeedback> : null}
      <DialogFooter>
        <Button type="button" disabled={save.isPending} onClick={() => save.mutate(false)}>
          Save draft
        </Button>
        <Button type="button" intent="primary" loading={save.isPending} disabled={!ok || files !== settled} onClick={() => save.mutate(true)}>
          Continue
        </Button>
      </DialogFooter>
    </>
  );
}
