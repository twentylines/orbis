import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { DialogFooter } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { useUserContext } from '@/context/user-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import type { FrameworkSetting, ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import {
  frameworkSettingsDefaults,
  frameworkSettingsMatch,
  type FrameworkSettingValue,
  type FrameworkSettingValues,
  type FrameworkThemeReference,
} from '@runtipi/common/schemas/theme-framework-preferences';
import type { FrameworkMode } from '@runtipi/common/schemas/theme-framework-registry';
import { resolveThemeFrameworkTokens } from '@runtipi/common/schemas/theme-framework-resolution';
import { frameworkSettingAllows } from '@runtipi/common/schemas/theme-framework-validation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useId, useRef, useState } from 'react';
import { frameworkCustomisationRequest, type FrameworkCustomisationSnapshot } from './framework-customisation-api';
import { frameworkAppearanceSelected } from './framework-startup';
import { useFrameworkAppearance } from './framework-workspace-appearance';
import './framework-customisation.css';

const FrameworkLayoutPreview = lazy(() => import('./framework-layout-preview'));

function SettingField({
  setting,
  assets,
  value,
  onChange,
  disabled,
}: {
  setting: FrameworkSetting;
  assets: ThemeFrameworkDocument['assets'];
  value: FrameworkSettingValue;
  onChange: (value: FrameworkSettingValue) => void;
  disabled: boolean;
}) {
  const id = useId();
  if (setting.kind === 'boolean') return <Switch label={setting.label} checked={value === true} disabled={disabled} onCheckedChange={onChange} />;
  const invalid = !frameworkSettingAllows(setting, value, assets);
  return (
    <div className="theme-framework-field">
      <label htmlFor={id}>{setting.label}</label>
      {setting.kind === 'enum' ? (
        <select id={id} className="form-select" disabled={disabled} value={String(value)} onChange={(event) => onChange(event.target.value)}>
          {setting.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : setting.kind === 'asset' ? (
        <select
          id={id}
          className="form-select"
          disabled={disabled}
          value={String(value ?? '')}
          onChange={(event) => onChange(event.target.value || null)}
        >
          <option value="">Theme default</option>
          {assets
            .filter(({ kind }) => kind === setting.assetKind)
            .map((asset) => (
              <option key={asset.id} value={asset.id}>
                {asset.id}
              </option>
            ))}
        </select>
      ) : setting.kind === 'integer' ? (
        <input
          id={id}
          className="form-control"
          type="number"
          min={setting.min}
          max={setting.max}
          step={setting.step}
          value={typeof value === 'number' && Number.isFinite(value) ? value : ''}
          placeholder="Theme default"
          disabled={disabled}
          aria-invalid={invalid || undefined}
          onChange={(event) => onChange(event.target.validity.badInput ? Number.NaN : event.target.value === '' ? null : event.target.valueAsNumber)}
        />
      ) : (
        <input
          id={id}
          className="form-control"
          type="text"
          autoComplete="off"
          spellCheck={false}
          maxLength={7}
          value={typeof value === 'string' ? value : ''}
          placeholder="Theme default"
          disabled={disabled}
          aria-invalid={invalid || undefined}
          onChange={(event) => onChange(event.target.value || null)}
        />
      )}
    </div>
  );
}

function PalettePreview({ document, values }: { document: ThemeFrameworkDocument; values: FrameworkSettingValues }) {
  const [mode, setMode] = useState<FrameworkMode>('light');
  const id = useId();
  const { colours } = resolveThemeFrameworkTokens(document, values, { mode, textScale: 1, reducedMotion: true });
  return (
    <div className="theme-framework-palette">
      <label htmlFor={id}>Colour preview</label>
      <select
        id={id}
        className="form-select"
        value={mode}
        onChange={(event) => {
          const next = event.target.value;
          if (next === 'light' || next === 'dark' || next === 'oled') setMode(next);
        }}
      >
        <option value="light">Light</option>
        <option value="dark">Dark</option>
        <option value="oled">OLED</option>
      </select>
      <div
        className="theme-framework-palette-samples"
        role="img"
        aria-label={Object.entries(colours)
          .map(([role, colour]) => `${role} ${colour}`)
          .join(', ')}
      >
        {Object.entries(colours).map(([role, colour]) => (
          <span key={role} style={{ backgroundColor: colour }} title={`${role} ${colour}`} />
        ))}
      </div>
    </div>
  );
}

function PreferencesForm({
  initial,
  theme,
  signal,
  onClose,
  accountId,
}: {
  initial: FrameworkCustomisationSnapshot;
  theme: FrameworkThemeReference;
  signal: AbortSignal;
  onClose: () => void;
  accountId: number;
}) {
  const { preferences, workspaceCapabilities } = useDesktopPreferences();
  const canApply = workspaceCapabilities?.frameworkThemes === true;
  const framework = useFrameworkAppearance(accountId, canApply);
  const [snapshot, setSnapshot] = useState(initial);
  const presetId = useId();
  const [draft, setDraft] = useState(initial.values);
  const [status, setStatus] = useState('');
  const [applyError, setApplyError] = useState('');
  const [showLayout, setShowLayout] = useState(false);
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const { document } = snapshot;
  const valid = frameworkSettingsMatch(document, draft);
  const baseline = new Map(snapshot.values.map(({ key, value }) => [key, value]));
  const dirty = draft.length !== baseline.size || draft.some(({ key, value }) => !baseline.has(key) || baseline.get(key) !== value);
  const values = frameworkSettingsDefaults(document, draft);
  const byKey = new Map(document.settings.map((setting) => [setting.key, setting]));
  const conditions = new Map(document.conditions.map(({ id, all }) => [id, all.every(({ setting, equals }) => values.get(setting) === equals)]));
  const visible = (condition?: string) => condition === undefined || conditions.get(condition) === true;
  const invalidKeys = new Set(
    draft
      .filter(({ key, value }) => {
        const setting = byKey.get(key);
        return !setting || !frameworkSettingAllows(setting, value, document.assets);
      })
      .map(({ key }) => key),
  );
  const isApplied =
    framework.appearance?.mode === 'framework' &&
    framework.appearance.document.id === theme.id &&
    framework.appearance.document.version === theme.version;

  const mutation = useMutation({
    mutationFn: (kind: 'save' | 'reload') =>
      frameworkCustomisationRequest(theme, signal, kind === 'save' ? { expectedRevision: snapshot.revision, values: draft } : undefined),
    meta: { invalidates: false },
    onSuccess: (next, kind) => {
      if (signal.aborted) return;
      setSnapshot(next);
      setDraft(next.values);
      setStatus(kind === 'save' ? 'Theme settings saved.' : 'Saved settings loaded.');
      if (kind === 'save') framework.refresh();
    },
  });

  const applyDisabled =
    isApplied || dirty || mutation.isPending || framework.refreshing || Boolean(framework.problem) || framework.appearance?.revision == null;

  function edit(key: string, value: FrameworkSettingValue) {
    setStatus('');
    setDraft((current) => [...current.filter((item) => item.key !== key), { key, value }]);
  }

  return (
    <form
      className="orbis-dialog-section theme-framework-customisation"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && (dirty || snapshot.settingsNeedReview) && !mutation.isPending) {
          setStatus('');
          mutation.mutate('save');
        }
      }}
    >
      <PalettePreview document={document} values={valid ? draft : snapshot.values} />
      <div>
        <Button ref={previewTrigger} type="button" variant="outline" onClick={() => setShowLayout(true)}>
          Preview layout
        </Button>
      </div>
      {showLayout ? (
        <Suspense fallback={<output>Preparing theme layout…</output>}>
          <FrameworkLayoutPreview
            document={document}
            values={valid ? draft : snapshot.values}
            textScale={preferences.appearance.textScale / 100}
            restoreFocusTo={previewTrigger}
            onClose={() => setShowLayout(false)}
          />
        </Suspense>
      ) : null}
      {document.customisation.presets.length ? (
        <div className="theme-framework-field">
          <label htmlFor={presetId}>Preset</label>
          <select
            id={presetId}
            className="form-select"
            value=""
            disabled={mutation.isPending}
            onChange={(event) => {
              const preset = document.customisation.presets.find(({ id }) => id === event.target.value);
              if (!preset) return;
              setStatus('');
              setDraft((current) => {
                const additions = new Set(preset.values.map(({ key }) => key));
                return [...current.filter(({ key }) => !additions.has(key)), ...preset.values];
              });
            }}
          >
            <option value="">Choose a preset</option>
            {document.customisation.presets.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {document.customisation.sections.map((section) => {
        const fields = section.settings.flatMap((key) => {
          const setting = byKey.get(key);
          return setting && (invalidKeys.has(key) || (visible(section.visibleWhen) && visible(setting.visibleWhen))) ? [setting] : [];
        });
        return fields.length ? (
          <fieldset className="theme-framework-settings-group" key={section.id}>
            <legend>{section.label}</legend>
            {fields.map((setting) => (
              <SettingField
                key={setting.key}
                setting={setting}
                assets={document.assets}
                value={values.get(setting.key) ?? null}
                onChange={(value) => edit(setting.key, value)}
                disabled={mutation.isPending}
              />
            ))}
          </fieldset>
        ) : null;
      })}
      {snapshot.settingsNeedReview ? (
        <InlineFeedback variant="warning" role="status">
          Review these defaults before replacing the saved settings.
        </InlineFeedback>
      ) : null}
      {valid ? null : <InlineFeedback>Enter a valid value in the highlighted field.</InlineFeedback>}
      {mutation.error ? (
        <div className="theme-framework-settings-error">
          <InlineFeedback>{mutation.error.message}</InlineFeedback>
          <Button type="button" onClick={() => mutation.mutate('reload')} disabled={mutation.isPending}>
            Reload saved settings
          </Button>
        </div>
      ) : null}
      {applyError ? <InlineFeedback>{applyError}</InlineFeedback> : null}
      {framework.problem ? (
        <div className="theme-framework-settings-error">
          <InlineFeedback variant={framework.stale ? 'warning' : 'danger'} role="status">
            {framework.stale ? 'Showing the last verified layout while the appearance service is unavailable.' : framework.problem}
          </InlineFeedback>
          <Button type="button" variant="outline" onClick={framework.refresh} disabled={framework.refreshing || framework.pending}>
            Retry appearance
          </Button>
        </div>
      ) : null}
      <output aria-live="polite">
        {mutation.isPending ? (mutation.variables === 'reload' ? 'Loading saved settings…' : 'Saving settings…') : status}
      </output>
      <DialogFooter className="theme-framework-settings-footer">
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
        {canApply ? (
          <Button
            type="button"
            loading={framework.pending}
            disabled={applyDisabled}
            onClick={() => {
              const expectedRevision = framework.appearance?.revision;
              if (expectedRevision == null || applyDisabled) return;
              setApplyError('');
              void framework.change({ expectedRevision, selection: { kind: 'framework', theme } }).then(
                (appearance) => {
                  if (appearance.mode === 'framework') {
                    window.dispatchEvent(new Event(frameworkAppearanceSelected));
                    onClose();
                  } else setApplyError('This layout could not be applied.');
                },
                (error: unknown) => setApplyError(error instanceof Error ? error.message : 'This layout could not be applied.'),
              );
            }}
          >
            {isApplied ? 'Layout active' : 'Use layout'}
          </Button>
        ) : null}
        {document.settings.length ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={mutation.isPending || !draft.length}
              onClick={() => {
                setDraft([]);
                setStatus('');
              }}
            >
              Use theme defaults
            </Button>
            <Button type="submit" disabled={mutation.isPending || !valid || (!dirty && !snapshot.settingsNeedReview)}>
              Save settings
            </Button>
          </>
        ) : null}
      </DialogFooter>
    </form>
  );
}

export default function FrameworkCustomisation({
  theme,
  accountId,
  onClose,
}: {
  theme: FrameworkThemeReference;
  accountId: number;
  onClose: () => void;
}) {
  const { sessionAbortSignal } = useUserContext();
  const query = useQuery({
    queryKey: ['framework-theme-settings', accountId, theme.id, theme.version],
    queryFn: ({ signal }) => frameworkCustomisationRequest(theme, AbortSignal.any([signal, sessionAbortSignal])),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  if (query.isPending)
    return (
      <div className="orbis-dialog-section">
        <output>Loading theme settings…</output>
      </div>
    );
  if (query.error)
    return (
      <div className="orbis-dialog-section theme-framework-settings-error">
        <InlineFeedback>{query.error.message}</InlineFeedback>
        <Button type="button" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    );
  if (sessionAbortSignal.aborted) return null;
  return <PreferencesForm initial={query.data} theme={theme} signal={sessionAbortSignal} onClose={onClose} accountId={accountId} />;
}
