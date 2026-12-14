import { isComposingInput } from '@/lib/keyboard-input';
import type { FrameworkAsset, FrameworkNode, FrameworkSetting, ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import {
  frameworkSettingsDefaults,
  type FrameworkSettingValue,
  type FrameworkSettingValues,
} from '@runtipi/common/schemas/theme-framework-preferences';
import {
  frameworkActions,
  type FrameworkActionId,
  type FrameworkComponentId,
  type FrameworkSlotId,
} from '@runtipi/common/schemas/theme-framework-registry';
import type {
  FrameworkFlowRegion,
  FrameworkProjectedNode,
  FrameworkProjection,
  FrameworkRect,
} from '@runtipi/common/schemas/theme-framework-resolution';
import { frameworkSettingAllows } from '@runtipi/common/schemas/theme-framework-validation';
import { useContext, useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { FrameworkAssetSession, retainFrameworkImage } from './framework-assets';
import { frameworkFontFamily, frameworkLineHeight } from './framework-layout-measure';
import { frameworkVariantTokens } from './framework-shell-palette';
import './framework-layout-view.css';

type Anchor = Extract<FrameworkNode, { kind: 'core' }>;
export type FrameworkLayoutBindings = {
  renderCore: (node: Anchor, variant: string) => ReactNode;
  scopes: Readonly<Partial<Record<FrameworkSlotId, (typeof frameworkActions)[FrameworkActionId]['context']>>>;
  onAction: (action: FrameworkActionId, slot?: FrameworkSlotId) => void;
  onSetting: (key: string, value: FrameworkSettingValue) => void;
  onAssetError: () => void;
  icons: Readonly<Partial<Record<FrameworkActionId, FrameworkAsset>>>;
};

type RenderTokens = ThemeFrameworkDocument['tokens'] & { backgroundInk: string };
type Props = {
  document: ThemeFrameworkDocument;
  values: FrameworkSettingValues;
  projection: FrameworkProjection;
  tokens: RenderTokens;
  bindings: FrameworkLayoutBindings;
  verifiedFont?: string;
  textScale: number;
  deferImages?: boolean;
  staging?: boolean;
};
type Entry = {
  node: FrameworkNode;
  position: FrameworkProjectedNode;
  children: Entry[];
  region?: FrameworkFlowRegion;
};
type Layer = { region: FrameworkFlowRegion; entries: Entry[] };
type FrameModel = {
  document: ThemeFrameworkDocument;
  effective: Map<string, FrameworkSettingValue>;
  settings: Map<string, FrameworkSetting>;
  assets: Map<string, FrameworkAsset>;
  variants: Map<FrameworkComponentId, string>;
  bindings: FrameworkLayoutBindings;
  deferImages?: boolean;
  staging?: boolean;
};

function bounds(rect: FrameworkRect): CSSProperties {
  return { left: rect.x, top: rect.y, width: rect.width, height: rect.height };
}

const imagePreparations = new WeakMap<HTMLImageElement, () => Promise<void>>();
export async function prepareFrameworkImage(image: HTMLImageElement) {
  await imagePreparations.get(image)?.();
}

function buildLayout(document: ThemeFrameworkDocument, projection: FrameworkProjection): Layer | null {
  const layout = document.layouts.find(({ viewport }) => viewport === projection.profile);
  const root = projection.regions.find(({ parent }) => parent === null);
  if (projection.status !== 'resolved' || !layout || !root) return null;
  const byId = new Map(layout.nodes.map((node) => [node.id, node]));
  const regions = new Map(projection.regions.map((region) => [region.parent, region]));
  const entries = new Map<string, Entry>();
  const children: Entry[] = [];
  for (const position of projection.nodes) {
    const node = byId.get(position.id);
    if (!node || node.parent !== position.parent || entries.has(position.id)) return null;
    entries.set(node.id, { node, position, children: [], region: regions.get(node.id) });
  }
  for (const entry of entries.values()) {
    if (entry.node.parent === null) children.push(entry);
    else {
      const parent = entries.get(entry.node.parent);
      if (parent?.node.kind !== 'group' || !parent.region) return null;
      parent.children.push(entry);
    }
  }
  const ordered = (siblings: Entry[]) => {
    siblings.sort((a, b) => a.position.order - b.position.order);
    for (const sibling of siblings) ordered(sibling.children);
  };
  ordered(children);
  return { region: root, entries: children };
}

function AssetImage({ asset, alt, model, icon = false }: { asset: FrameworkAsset; alt: string; model: FrameModel; icon?: boolean }) {
  const session = useContext(FrameworkAssetSession);
  const ref = useRef<HTMLImageElement>(null);
  const { document, deferImages } = model;
  const { onAssetError } = model.bindings;
  useLayoutEffect(() => {
    const image = ref.current;
    if (!image) return;
    const lease = retainFrameworkImage(document, asset, session);
    let active = true;
    const prepare = async () => {
      const url = await lease.prepare();
      if (active && image.src !== url) image.src = url;
    };
    imagePreparations.set(image, prepare);
    const start = () => {
      void prepare().catch(() => {
        if (active) onAssetError();
      });
    };
    const observer: IntersectionObserver | null =
      deferImages && typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
            observer?.disconnect();
            start();
          })
        : null;
    if (observer) observer.observe(image);
    else start();
    return () => {
      active = false;
      observer?.disconnect();
      imagePreparations.delete(image);
      lease.release();
    };
  }, [asset, document, deferImages, onAssetError, session]);
  if (!('width' in asset)) return null;
  return (
    <img
      ref={ref}
      className={icon ? 'framework-action-icon' : 'framework-layout-image'}
      alt={alt}
      width={asset.width}
      height={asset.height}
      data-framework-asset=""
      loading={model.deferImages ? 'lazy' : undefined}
      decoding="async"
      onError={onAssetError}
    />
  );
}

type ValueFieldProps = {
  setting: FrameworkSetting;
  value: FrameworkSettingValue;
  assets: ThemeFrameworkDocument['assets'];
  onValue: (value: FrameworkSettingValue) => void;
};
function ValueField({ setting, value, assets, onValue }: ValueFieldProps) {
  const id = useId();
  if (setting.kind === 'boolean') {
    return (
      <label className="framework-layout-field framework-layout-checkbox" htmlFor={id}>
        <input id={id} type="checkbox" checked={value === true} onChange={(event) => onValue(event.currentTarget.checked)} />
        <span>{setting.label}</span>
      </label>
    );
  }
  const literal = value === null ? '' : String(value);
  return (
    <div className="framework-layout-field">
      <label htmlFor={id}>{setting.label}</label>
      {setting.kind === 'enum' ? (
        <select id={id} value={literal} onChange={(event) => onValue(event.currentTarget.value)}>
          {setting.options.map(({ value: choice, label }) => (
            <option key={choice} value={choice}>
              {label}
            </option>
          ))}
        </select>
      ) : setting.kind === 'asset' ? (
        <select id={id} value={literal} onChange={(event) => onValue(event.currentTarget.value || null)}>
          <option value="">Theme default</option>
          {assets
            .filter(({ kind }) => kind === setting.assetKind)
            .map((asset) => (
              <option key={asset.id} value={asset.id}>
                {asset.id}
              </option>
            ))}
        </select>
      ) : (
        <input
          key={literal}
          id={id}
          type={setting.kind === 'integer' ? 'number' : 'text'}
          min={setting.kind === 'integer' ? setting.min : undefined}
          max={setting.kind === 'integer' ? setting.max : undefined}
          step={setting.kind === 'integer' ? setting.step : undefined}
          maxLength={setting.kind === 'colour' ? 7 : undefined}
          defaultValue={literal}
          placeholder="Theme default"
          onBlur={(event) => {
            const field = event.currentTarget;
            const next = field.value === '' ? null : setting.kind === 'integer' ? field.valueAsNumber : field.value;
            if (frameworkSettingAllows(setting, next, assets)) {
              if (next !== value) onValue(next);
            } else field.value = literal;
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !isComposingInput(event.nativeEvent)) event.currentTarget.blur();
          }}
        />
      )}
    </div>
  );
}

function ActionNode({ node, model }: { node: Extract<FrameworkNode, { kind: 'action' }>; model: FrameModel }) {
  const context = frameworkActions[node.action].context;
  const unavailable = context !== 'none' && model.bindings.scopes[node.slot] !== context;
  const icon = model.bindings.icons[node.action];
  return (
    <button
      type="button"
      className="framework-layout-action"
      data-framework-action={node.action}
      disabled={unavailable}
      onClick={(event) => {
        if (event.nativeEvent.isTrusted && !unavailable) model.bindings.onAction(node.action, node.slot);
      }}
    >
      {icon ? <AssetImage asset={icon} alt="" model={model} icon /> : null}
      <span>{node.label}</span>
    </button>
  );
}

function ItemContent({ entry, model }: { entry: Entry; model: FrameModel }) {
  const { node, children, region } = entry;
  switch (node.kind) {
    case 'core':
      return model.staging ? null : model.bindings.renderCore(node, model.variants.get(node.component) ?? 'standard');
    case 'group':
      return (
        <>
          <h2 className="framework-group-heading">{node.label}</h2>
          {region ? <FlowLayer entries={children} region={region} model={model} /> : null}
        </>
      );
    case 'text':
      return <p className="framework-layout-text">{node.text}</p>;
    case 'image': {
      const asset = model.assets.get(node.asset);
      return asset ? <AssetImage asset={asset} alt={node.alt} model={model} /> : null;
    }
    case 'action':
      return <ActionNode node={node} model={model} />;
    case 'control': {
      const setting = model.settings.get(node.setting);
      return setting ? (
        <ValueField
          setting={setting}
          value={model.effective.get(setting.key) ?? null}
          assets={model.document.assets}
          onValue={(value) => model.bindings.onSetting(setting.key, value)}
        />
      ) : null;
    }
  }
}

function FlowLayer({ region, entries, model }: Layer & { model: FrameModel }) {
  const scrolls = region.contentHeight > region.rect.height + 1;
  return (
    <div className="framework-flow-offset" style={{ paddingLeft: region.rect.x, paddingTop: region.rect.y }}>
      <section
        className="framework-flow-region"
        style={{ width: region.rect.width, height: region.rect.height }}
        tabIndex={scrolls ? 0 : undefined}
        aria-label={scrolls ? 'Scrollable theme content' : undefined}
      >
        {entries.map((entry) => {
          const { position, node } = entry;
          // Flow frames have a local containing block. Docked and floating
          // frames stay anchored outside the scroll clip in the same DOM order.
          const frame = (
            <div
              className="framework-layout-frame"
              data-framework-layer={position.layer}
              data-framework-node={node.id}
              data-framework-space={position.space}
              data-framework-kind={node.kind}
              data-framework-component={node.kind === 'core' ? node.component : undefined}
              data-framework-scroll={node.constraints?.scroll}
              data-framework-variant={node.kind === 'core' ? (model.variants.get(node.component) ?? 'standard') : undefined}
              style={bounds(position.rect)}
            >
              <ItemContent entry={entry} model={model} />
            </div>
          );
          return (
            <div key={node.id} className={position.space === 'flow-content' ? 'framework-flow-frame' : 'framework-anchor-frame'}>
              {frame}
            </div>
          );
        })}
        <div aria-hidden="true" style={{ height: region.contentHeight }} />
      </section>
    </div>
  );
}

const curves = { linear: 'linear', standard: 'ease-in-out', decelerate: 'ease-out' } as const;
function themeStyle(tokens: RenderTokens, verifiedFont?: string) {
  return {
    fontFamily: frameworkFontFamily(tokens.typography.family, verifiedFont),
    fontSize: tokens.typography.baseSize * tokens.typography.scale,
    lineHeight: frameworkLineHeight,
    '--framework-authored-background': tokens.colours.background,
    '--framework-authored-background-ink': tokens.backgroundInk,
    '--framework-authored-surface': tokens.colours.surface,
    '--framework-authored-ink': tokens.colours.ink,
    '--framework-authored-accent': tokens.colours.accent,
    '--framework-authored-focus': tokens.colours.focus,
    '--framework-radius': `${tokens.shape.radius}px`,
    '--framework-border': `${tokens.shape.borderWidth}px`,
    '--framework-duration': `${tokens.motion.duration}ms`,
    '--framework-curve': curves[tokens.motion.curve],
  } as CSSProperties;
}

export function FrameworkLayoutView({ document, values, projection, tokens, bindings, verifiedFont, textScale, deferImages, staging }: Props) {
  const layout = buildLayout(document, projection);
  if (!layout) return null;
  const model: FrameModel = {
    document,
    effective: frameworkSettingsDefaults(document, values),
    settings: new Map(document.settings.map((setting) => [setting.key, setting])),
    assets: new Map(document.assets.map((asset) => [asset.id, asset])),
    variants: new Map(document.components.map(({ id, variant }) => [id, variant])),
    bindings,
    deferImages,
    staging,
  };
  return (
    <>
      <div
        className="framework-layout-theme"
        data-framework-variants={frameworkVariantTokens(document.components)}
        style={{ ...themeStyle(tokens, verifiedFont), ...bounds(projection.viewport), visibility: staging ? 'hidden' : undefined }}
        data-framework-profile={projection.profile}
        data-framework-preparing={staging || undefined}
      >
        <FlowLayer {...layout} model={model} />
      </div>
      <section className="framework-escape-layer" aria-label="Workspace controls" hidden={staging}>
        {projection.escapes.map(({ id, action, label, rect }) => (
          <button
            key={id}
            type="button"
            data-framework-action={action}
            style={{ ...bounds(rect), fontSize: 16 * textScale }}
            onClick={(event) => {
              if (event.nativeEvent.isTrusted) bindings.onAction(action);
            }}
          >
            {label}
          </button>
        ))}
      </section>
    </>
  );
}
