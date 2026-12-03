# Theme framework contract v1

The framework provides an operator catalogue, package review and account-scoped installation. Installed packages can render in the layout preview while `themeFrameworkRuntimeAvailable` gates application to the workspace. Existing appearance, saved preferences and cosmetic pack loading continue through the existing runtime. No package JavaScript, hooks, CSS, selectors, HTML, remote asset URLs or arbitrary action arguments are accepted.

## Entry points

Import the following modules from `@runtipi/common/schemas/`:

| Module | Public contract |
| --- | --- |
| `theme-framework-contract` | `themeFrameworkDocumentSchema`, inferred `ThemeFrameworkDocument`, structural member schemas and `themeFrameworkJsonSchema()` |
| `theme-framework-registry` | API version, registered components/slots/actions/sound events, viewport constraints, silent bindings and inactive runtime flag |
| `theme-framework-validation` | `validateThemeFrameworkDocument()` and `frameworkSettingAllows()` |
| `theme-framework-compatibility` | Hard host compatibility, installed-version UI support reconciliation/dismissal and gesture-aware sound resolution |
| `theme-framework-resolution` | Pure mode/condition/token/icon resolution and protected core layout projection |
| `theme-framework-adapter` | Host-only lossless legacy presentation adapter |

The manifest discriminator is exactly `schema: "orbis.theme-framework.v1"`. It is distinct from legacy `formatVersion: 1` cosmetic manifests and from `orbis.theme-legacy-adapter.v1` host presentations. One format must never be relabelled to claim another format's capabilities. IDs are lower-case dotted or hyphenated names, maximum 64 characters. Reserved prototype names are forbidden. Package ID `default` and IDs beginning with `orbis-` are reserved to the host; a package cannot impersonate Default.

The generated structural schema is [`packages/common/json-schemas/theme-framework-v1.json`](./json-schemas/theme-framework-v1.json). Regenerate with `bun packages/common/script/gen-theme-framework-schema.ts`; use `--check` to verify it without writing. It is produced from the same ArkType validation schema, using JSON Schema draft 2020-12. It deliberately does not pretend to describe every semantic constraint.

## Validation boundary

Consumers must call `validateThemeFrameworkDocument()` on parsed JSON, before compatibility checks or storage. Success returns a detached document; failure returns bounded issue codes and paths without echoing untrusted text. The validator rejects accessor properties, symbols, non-JSON values, excessive nesting and object graphs exceeding 30,000 inspected values. It rejects unknown fields at every schema object boundary. It does not execute package code.

Structural validation enforces types, enums, field limits, fixed file syntax and closed objects. Semantic validation additionally enforces unique IDs, references, typed defaults and presets, resource totals, visibility/parent cycles, component variants, layout constraints, sound assets and reserved identities. Schema-only acceptance is insufficient for admission.

The operator archive review checks a downloaded package against the current catalogue. It accepts gzip-compressed USTAR with `theme.json` first, and ZIP with stored or deflated members in any order. Each archive must include one regular file at the exact path of every declared asset. Directory entries are optional and must be parents of declared assets. The reader verifies package and asset lengths and SHA-256, plus ZIP entry names, compression metadata and checksums. It checks media headers and actual decoding. FFmpeg verifies raster dimensions and audio sample counts, and the WOFF2 decoder verifies font decompression. Both tools ship in the Core image. Decoding has time and output limits. Font scratch files are removed after review.

Asset descriptors use local paths beneath `assets/` for PNG/JPEG/WebP raster images and icons, WOFF2 fonts and MP3/OGG/WAV audio. The limits are 128 assets, 8 MiB per asset and 64 MiB total. Fonts have a 4 MiB limit. Icons have a 1 MiB and 1024×1024 limit. Raster images may contain up to 33,554,432 pixels and audio may last up to 30 seconds. Actual decoded audio duration must be within 100 milliseconds of the manifest value. Archive review returns verification metadata. The renderer remains gated until runtime admission is available.

## Installed versions

Open the Themes tab in the App Store to install and update packages or manage installed versions. Rollback and removal remain available during catalogue outages. The Store shows when this version of Orbis supports only package management.

The operator session API installs a catalogue version at `POST /api/theme-framework/packages/{id}/{version}/install`. Orbis writes verified assets to private account storage and publishes the version only after the checked manifest and all asset files are in place. Installing a newer version retains one previous version for rollback. The account registry has room for up to 12 packages and 256 MiB of verified storage including retained versions.

`GET /api/theme-framework/installed` lists current and retained versions. Use `POST /api/theme-framework/installed/{id}/{version}/rollback` with the exact retained version. Use `DELETE /api/theme-framework/installed/{id}/{version}` with the current version. Repeating a completed rollback or removal leaves its outcome in place. Deferred cleanup retries on the next package mutation.

Manifest and asset reads are restricted to the current installed version in the operator session's account. The server checks the stored manifest and declared hash before serving bytes. Installed package operations have no effect on the active appearance while the runtime is gated.

## Stable registry and core behaviour

API version 1 registers shell system bar/navigation/session/workspace, dialog/notification layers, settings recovery, button/dropdown/slider/checkbox/colour controls and dialog/window/notification surfaces. Theme documents choose from each component's registered variants. Missing selections use the standard variant. The optional `framed` variant applies theme shape tokens and a defined edge to native Orbis controls and frames. A pack can select framed styling for the whole shell or mix variants by component. It supplies data for these styles, and Orbis owns layout safety, focus and interaction. The contents of an embedded app retain that app's styling.

Slots are `shell.header`, `shell.primary`, `shell.footer`, `shell.sidebar`, `shell.overlay`, `window.toolbar`, `settings.header`, `settings.content` and `notification.actions`. IDs are semantic integration points, never internal CSS selectors. The registry and its nested registrations are frozen. Future incompatible meanings require a new API version, not reuse of an existing ID.

Registered actions navigate Home/Apps/Store/Monitor/Updates/Settings, log out, close/minimise/maximise a window or dismiss a notification. All are user-gesture bound. Window and notification actions require the matching host-owned context and slot; package data cannot provide object IDs or privilege. Logout retains core-owned confirmation. A renderer must dispatch through core handlers with existing authentication, authorisation, confirmation and state checks; registry membership never grants authority. No actions execute commands, change host configuration or directly reset/restore data.

## Responsive layouts and essential controls

Every document declares exactly one phone, tablet and desktop layout. Contract minimums are 320×480, 620×480 and 1100×640; maximum columns are 1, 8 and 12. The host chooses the actual projection using both dimensions. Desktop launcher/window behaviour must not appear below the desktop minimums. These are validator limits, not proof of actual geometry, zoom or native interaction.

Flat nodes declare a stable ID, slot, parent, order, safe anchor and placement. Flow supports a bounded span; dock supports a registered edge; floating uses percentage bounds. Added group/text/image/action/control nodes use `theme.` IDs. Ordinary text/image/action/control additions are restricted to the primary/settings-content/window-toolbar/notification-actions slots. Groups may use registered slots and carry compatible core instances as well as permitted additions; parent and child share a slot. Groups do not replace protected host layers or permanent escape surfaces. Images require a declared raster asset and alternative text; controls reference a declared setting. Text is plain data, not HTML.

Navigation, session, dialogs, notifications and settings recovery must each appear once in every profile with their exact registered component ID. They and their group ancestors cannot be conditional or non-scrollably clipped. Core nodes may use flow, docking, floating or host placement and may be grouped within registered compatible slots. Layout-mounted core instances retain their core-owned behaviour. Atomic control/surface registrations remain styling classes rather than invented standalone behaviour; action/control nodes use registered actions/settings. The registry records movable instances, allowed slots and minimum sizes.

Every node chooses `viewport.safe` when it is a root, or `parent.content` when grouped. Parent references must target a group in the same slot. Groups select row or column arrangement, allow natural wrapping and have a maximum depth of eight. Minimum dimensions, maximum frame dimensions, content scrolling and viewport bounds constrain resizing. Unsupported slots, unsafe anchors, duplicate ordering, parent cycles, hidden essential ancestry, under-sized interactive constraints and out-of-bounds percentages fail validation.

Dock and float placements explicitly declare `fallback: "flow"`. Float percentages are relative to their safe parent anchor, never the physical screen or an arbitrary CSS containing block. The pure resolver permits floating on roomy desktops when measured content fits without collisions or a scrolling sibling region. Phone layouts, enlarged text, collisions and insufficient space reflow those nodes in declared order. The resolver restarts a parent arrangement when a desktop float must fall back, rather than appending it after later controls. Docking reserves a fixed edge outside the flow scroll region; narrow or enlarged projections reflow docking into document order. Core reordering/resizing/grouping/docking/floating now have executable projection rules, rather than an unconditional host-only restriction.

### Permanent host escape reservations

`frameworkEscapeAnchors` registers `escape.navigation`, `escape.session` and `escape.recovery`, bound respectively to core-owned `navigation.open`, `session.open` and `theme.recover`. The recovery action retains core confirmation and selects Default through core behaviour; it never performs a host reset. A manifest cannot replace or provide these reservations. The projection returns their immutable labelled frames separately from themed nodes, in a permanent `host-escape` layer, with no group parent or condition. They lie outside the theme viewport and every theme scroll/clipping region. The host must render this layer above both theme additions and host overlay content; package data has no z-index or event-handler override.

Escape labels use host-owned system typography, icons and accessible colours; theme font/token/icon overrides do not apply to them. The projection marks their style `host-accessible`. Labels use trusted host localisation and real host text measurement, wrap naturally and preserve minimum touch targets. If the safe viewport cannot contain the escape reservation and a usable content region, the result requests the host fallback. A host must never activate a themed projection after that result, remove these controls because a group is hidden, or place a theme covering surface above them. The fallback itself must remain the host's independently accessible Default surface.

### Pure projection API

`resolveThemeFrameworkLayout(document, values, host)` validates the document, selects a phone/tablet/desktop profile using both dimensions adjusted for host text scale, and resolves conditions/tokens. Host input supplies safe-area insets plus trusted deterministic text and core-content measurement functions. These callbacks are application code, never manifest hooks. Their width argument is the actual available wrapping width; scale includes resolved typography size/scale and host enlargement; family is the validated font-family ID. The future renderer must use the same verified font metrics and actual core content, not estimates or current-state guesses.

The result contains `viewport`, immutable `escapes`, projected `nodes` and per-parent flow `regions`. Root geometry is relative to the returned theme viewport. Each node returns its explicit logical `order`; callers use that order within each parent for the reading/focus sequence. A node with `space: "anchor"` uses its safe parent anchor; a node with `space: "flow-content"` uses its parent's returned flow region and content coordinates. Group child coordinates are local to that group; the group's region includes its visible heading offset. Dock/float frames are outside the flow scroller. A region reports the entire scrollable content height, its bounded visible rectangle, `overflow: "auto"` and focus reveal. Frames can scroll internally when their measured content exceeds the safe frame height; the text/content height is retained and never replaced by an ellipsis or an undersized measurement.

Callers must implement this coordinate/scroll hierarchy exactly. Painting flow-content coordinates directly into the viewport would violate the contract. The host retains word wrapping, logical reading order, keyboard reveal, protected-layer order, accessible targets and non-overlap. Unreflowable words/core content, impossible group headings, oversized content or projection work beyond 8,192 node measurements produce `status: "host-fallback"` with no accepted themed nodes/regions. Existing escape reservations remain available when they were measurable; invalid trusted measurements throw. A fallback result is not successful themed layout support for that input.

### Dialog and notification placement

A root `host` placement keeps the ordinary Orbis location for dialogs or notifications. A placed layer uses its visible projected frame after the layout resolves. Group and flow clips constrain that frame. Orbis can expand a small frame within the safe viewport to give actual content room to wrap and scroll. If the frame has no visible area after reflow, dialogs use the safe viewport and notices move to its top right. Overlay placement updates with the responsive layout and stays fixed while the theme's content scrolls.

Ordinary dialogs and notification cards keep their native portals, focus behavior and actions. A dialog sheet sits at the bottom of its usable region. Full-screen scenes and pointer-anchored action confirmations use their own presentation. A modal takes precedence over placed notifications, and the projected region stays clear of the permanent escape controls.

The algorithm is renderer-independent. Its synthetic measurement tests do not establish browser font layout, live component integration, focus behaviour, screen-reader order, contrast, animation or native accessibility. Runtime integration must verify these independently before enabling packages.

## Tokens, modes and Customisation

Fixed token fields cover semantic colours, typography, spacing, shape and bounded motion. Registered token IDs are closed semantic paths, not CSS selectors. Fonts reference a built-in family or declared local font asset. `modes` supplies typed token overrides for light, dark and OLED. Resolution starts with base tokens; OLED inherits dark overrides before OLED overrides. Missing mode overrides retain base values.

`tokenRules` contains bounded condition-based assignments for all modes or one explicit mode. Matching rules apply in declaration order. `tokenBindings` binds a registered token to a compatible declared setting using identity or numeric percent conversion. Validation checks the setting's entire allowable numeric range/enum against the target token, not only the current default. No property paths outside the registry, arithmetic expressions, templates or executable transforms are permitted. Explicit zero is applied; null inherits the preceding token value.

`resolveThemeFrameworkTokens(document, values, host)` executes base → mode → matching condition rules → valid dynamic bindings → host accessibility overrides. Host enlargement multiplies the theme typography scale, host reduced motion sets duration to zero, and trusted forced colours replace the entire semantic colour map last. Saved inputs must have unique known keys and allowed typed values; unknown/malformed values fail rather than silently entering another namespace. Conditions read these typed effective values plus defaults. The returned object is detached, and resolution does not save preferences or affect the current runtime.

`icons` maps registered semantic roles to declared raster assets whose kind is exactly `icon`, or to `null` for the core default. Optional conditions and icon-asset settings allow safe declarative selection. `resolveThemeFrameworkIcon()` applies all-mode entries, then requested mode entries (dark before OLED), preserving declaration order within each tier. Null settings inherit the map's asset; a null map requests the core icon. Missing/wrong-kind assets fail validation. Results contain detached verified-declaration metadata or a core role, never a current icon URL, remote fetch, SVG or executable asset. Actual byte verification/loading remains a package-reader responsibility.

Settings are boolean, stepped integer, enum, colour or local asset selection, with typed defaults. Explicit `false`, `0` and `null` retain their meaning. Each setting belongs to exactly one declared section whose ID matches its group. Section/setting visibility uses bounded conjunctions of typed equality comparisons; visibility cannot depend on itself through section or setting cycles. Presets contain unique known keys and allowed values. Host accessibility/recovery controls stay available through `hostControls: "always"`; packages cannot replace them.

Namespace ownership is the exact theme ID plus its settings version. Open Customise on an installed theme to edit its typed values, apply a preset or preview its light, dark and OLED palettes. The operator session API reads and saves these values at `/api/theme-framework/installed/{id}/{version}/settings`. Saves require the displayed revision. Updates and rollbacks retain each namespace independently, including explicit null, false and zero. An incompatible settings version requires a separately reviewed migration contract.

**Preview layout** renders the draft settings, responsive positions and installed assets in a full-screen preview. The preview uses Orbis-owned navigation, account and exit controls. Actions and edits in the preview affect its sample workspace. If the projection or an installed image or font is unavailable, the preview offers a return to Customise. When a theme defines sounds, the operator can enable them in the preview and hear the bound navigation or control event after a trusted gesture.

The account appearance API resolves an explicit framework selection, Default or the legacy appearance path. It checks the exact installed version, host compatibility and stored settings before returning a framework document. Missing or incompatible resources and a gated renderer resolve to Default. Package updates, rollbacks and removal update the framework selection in the same registry transaction. The renderer gate controls activation.

## Hard host requirements and soft UI support

`requires.api` is 1. `requires.releases` lists exact supported host releases, including explicit beta/RC releases when applicable. Leading `v` is equivalent; prerelease and stable releases remain distinct. Duplicate canonical releases are invalid. `evaluateThemeFrameworkCompatibility()` reports hard API/release checks separately from the inactive runtime flag. Passing these checks is not installation permission or runtime support.

`supportsUiRevisions` declares numbered host UI revisions supported by the installed document. It is independent of exact release requirements. A host supplies a revision only when an explicit UI change requires theme optimisation; ordinary releases supply `null`. Reconciliation retains unresolved revisions through later ordinary updates. State is bound to the exact theme ID and installed package version, never the latest catalogue metadata. Other themes require separate state; crossing namespaces fails.

Dismissal copies pending revisions into a dismissed set but never clears underlying pending status. A newly marked unsupported UI revision or a changed installed version can show the notice again. Updating the installed theme clears only revisions it declares supported. Future UI must show a small dismissible notice inside Customisation only, without global banners, repeated popups or task badges. This module does not render or persist the notice.

## Sounds

Versioned semantic events cover login, logout, control activation, navigation, notification levels, window actions and dialog open and close. Omitted bindings and built-in adapter bindings are silent. A binding selects a declared local audio asset or explicitly silences the event with gain 0.

Live theme sound starts disabled. An operator can enable it for their account in the current browser and adjust its volume under Customisation. The host unlocks audio on an eligible trusted interaction, limits requests and playback, and multiplies the theme gain by the selected volume. The host stops sound on mute, when the page is hidden, when the theme changes, and when the session ends. Login is silent whenever the browser lacks an audio unlock. The preview has its own temporary sound setting.

## Legacy preservation

`adaptLegacyThemeFramework()` accepts only identities already in the host's reviewed legacy registry. It returns a distinct presentation, never a framework manifest. Stable identity `orbis-builtin@1.0.0` displays as **Default** while the original stored ID, existing descriptor and runtime remain unchanged. Built-in UI support is host-maintained. Legacy cosmetic themes retain their exact IDs/versions and are marked as undeclared for the new UI contract rather than claiming support.

Preferences and the entire existing namespace state are cloned unchanged, including inactive namespaces, explicit null/false/zero and settings versions. No new defaults are merged, no namespace is renamed, and no old theme is installed or activated. The adapter does not change current colour, wallpaper, layout or sound behaviour.

## Remaining integration

The live framework remains gated. Complete protected overlay placement and verify package updates, fallback and rollback together on the enabled build. Before release, check the resulting shell in native Chromium, Firefox, Safari and Ladybird at desktop and mobile sizes, including enlarged text.
