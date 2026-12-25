import './services-form.css';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { arktypeResolver } from '@hookform/resolvers/arktype';
import { dynamicComposeSchemaArk } from '@runtipi/common/schemas/dynamic-compose-ark';
import { dynamicComposeSchemaYaml, type DynamicComposeSchemaYaml } from '@runtipi/common/schemas/compose-yaml';
import { IconArrowsDownUp, IconCloudDataConnection, IconPlus, IconServer, IconSettings, IconVariable, IconX } from '@tabler/icons-react';
import { useForm } from 'react-hook-form';
import { type ComposeDraft, createMultiServiceStore, serviceProblem } from '@/stores/multiServiceStore';
import { useStore } from 'zustand';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { forwardRef, lazy, Suspense, useEffect, useImperativeHandle, useRef, useState } from 'react';
import clsx from 'clsx';
import { AdvancedConfig } from './elements/advanced';
import { PortsConfig } from './elements/ports';
import { VolumesConfig } from './elements/volumes';
import { EnvironmentConfig } from './elements/environment';
import { EssentialConfig } from './elements/essential';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { deepClean } from '@/utils/objects';
import { type } from 'arktype';
import { readComposeYaml } from './compose-form-source';
import { confirmDiscard } from '@/desktop/confirmation';
import { useUnsavedWork } from '@/desktop/page-frame';

const ComposeEditor = lazy(() => import('./compose-editor').then((module) => ({ default: module.ComposeEditor })));

type Props = {
  onSubmit: (data: typeof dynamicComposeSchemaArk.infer, composeExtras: Record<string, unknown>) => void;
  onSubmitYaml: (data: DynamicComposeSchemaYaml, source: string) => void;
  initial?: ComposeDraft;
  initialYaml?: string;
  submitLabel?: string;
  submitting?: boolean;
  /** The page around it asks by itself before it is left. */
  asksItself?: boolean;
};

export type MultiServiceFormHandle = {
  hasUnsavedChanges: () => boolean;
};

const cleanSchema = type.pipe((d) => dynamicComposeSchemaArk.omit('schemaVersion')(deepClean(d)));

export const MultiServiceForm = forwardRef<MultiServiceFormHandle, Props>(function MultiServiceForm(
  { onSubmit, onSubmitYaml, initial, initialYaml, submitLabel, submitting, asksItself },
  ref,
) {
  const { t } = useTranslation();
  const [store] = useState(() => createMultiServiceStore(initial));
  const {
    services,
    activeService,
    setActiveService,
    addService,
    removeService,
    updateService,
    updateFromYaml,
    updateFromJson,
    isDirty,
    setIsDirty,
    composeExtras,
  } = useStore(store);
  const [composeEditorOpen, setComposeEditorOpen] = useState(initialYaml !== undefined);
  const [saveAsYaml, setSaveAsYaml] = useState(initialYaml !== undefined);
  const [composeData, setComposeData] = useState<{ value: string; format: 'yaml' | 'json'; extras: Record<string, unknown>; error?: string }>({
    value: '',
    format: 'yaml',
    extras: {},
  });
  const [activeTab, setActiveTab] = useState('essentials');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sections = [
    { id: 'essentials', label: t('MULTI_SERVICE_TAB_ESSENTIALS'), icon: IconSettings, Config: EssentialConfig },
    { id: 'environment', label: t('MULTI_SERVICE_TAB_ENVIRONMENT'), icon: IconVariable, Config: EnvironmentConfig },
    { id: 'volumes', label: t('MULTI_SERVICE_TAB_VOLUMES'), icon: IconServer, Config: VolumesConfig },
    { id: 'ports', label: t('MULTI_SERVICE_TAB_PORTS'), icon: IconArrowsDownUp, Config: PortsConfig },
    { id: 'advanced', label: t('MULTI_SERVICE_TAB_ADVANCED'), icon: IconCloudDataConnection, Config: AdvancedConfig },
  ];

  const tabs = services[activeService] ? sections : [];

  const form = useForm<typeof dynamicComposeSchemaArk.infer>({
    resolver: arktypeResolver(cleanSchema as unknown as typeof dynamicComposeSchemaArk),
    defaultValues: {
      services,
    },
    mode: 'onSubmit',
    reValidateMode: 'onChange',
  });
  const configuration = JSON.stringify({ services, composeExtras });
  const initialConfiguration = useRef(configuration);
  const formDirty = form.formState.isDirty;
  const unsaved = isDirty || formDirty || configuration !== initialConfiguration.current;
  useUnsavedWork(unsaved && !submitting, { asksItself });
  useImperativeHandle(ref, () => ({ hasUnsavedChanges: () => unsaved }));

  // biome-ignore lint/suspicious/noExplicitAny: We need any type here
  function saveBeforeAction<T extends (...args: any[]) => any>(action: T) {
    return async (...args: Parameters<T>): Promise<ReturnType<T> | undefined> => {
      if (isDirty && composeEditorOpen) {
        const snapshot = store.getState();
        const confirmLeave = await confirmDiscard(t('MULTI_SERVICE_UNSAVED_CHANGES_CONFIRM'));
        if (!confirmLeave || !mounted.current || store.getState() !== snapshot) {
          return undefined;
        }

        setIsDirty(false);
      }

      const values = form.getValues();
      values.services.forEach((service, index) => {
        updateService(index, service);
      });

      return action(...args);
    };
  }

  useEffect(() => {
    form.setValue('services', services);
  }, [services, form.setValue]);

  const hasSectionErrors = (section: string, index: number): boolean => {
    const serviceErrors = form.formState.errors?.services?.[index];
    if (!serviceErrors) return false;

    switch (section) {
      case 'essentials':
        return Boolean(serviceErrors.name || serviceErrors.image || serviceErrors.internalPort);
      case 'environment':
        return Boolean(serviceErrors.environment?.some?.((env) => env?.key || env?.value));
      case 'volumes':
        return Boolean(serviceErrors.volumes?.some?.((volume) => volume?.hostPath || volume?.containerPath));
      case 'ports':
        return Boolean(serviceErrors.addPorts?.some?.((port) => port?.hostPort || port?.containerPort || port?.interface));
      default:
        return Boolean(
          serviceErrors.networkMode || serviceErrors.workingDir || serviceErrors.user || serviceErrors.hostname || serviceErrors.privileged,
        );
    }
  };

  const handleSubmit = async (data: typeof dynamicComposeSchemaArk.infer) => {
    if (composeEditorOpen || submitting) return;
    const dataWithVersion = { ...data, schemaVersion: 2 } as typeof dynamicComposeSchemaArk.infer;
    const problem = serviceProblem(dataWithVersion);
    if (problem) toast.error(problem);
    else onSubmit(dataWithVersion, composeExtras);
  };

  const handleComposeSave = () => {
    if (composeData.error || !composeData.value.trim() || submitting) return;
    form.clearErrors();
    if (composeData.format === 'json') {
      const { services: draftServices, overrides } = JSON.parse(composeData.value) as typeof dynamicComposeSchemaArk.infer;
      if (overrides?.length) {
        toast.error('Switch to YAML to keep the architecture overrides.');
        return;
      }
      updateFromJson(draftServices, composeData.extras);
      return;
    }
    try {
      const source = readComposeYaml(composeData.value);
      if (!saveAsYaml) {
        setSaveAsYaml(updateFromYaml(source) === 'yaml-only');
        return;
      }
      const parsed = dynamicComposeSchemaYaml(source);
      if (parsed instanceof type.errors) {
        toast.error(t('MULTI_SERVICE_YAML_INVALID_FORMAT'));
        return;
      }
      if (Object.values(parsed.services).filter((service) => service['x-runtipi']?.is_main === true).length !== 1) {
        toast.error('There must be exactly one main service.');
        return;
      }
      JSON.stringify(parsed, (_key, value: unknown) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Compose numbers must be finite.');
        return value;
      });
      onSubmitYaml(parsed, composeData.value);
    } catch {
      toast.error(t('MULTI_SERVICE_YAML_INVALID_FORMAT'));
    }
  };

  return (
    <form className="flex flex-col" onSubmit={form.handleSubmit(handleSubmit)}>
      <div className="service-compose-panel">
        {composeEditorOpen && (
          <>
            {saveAsYaml && <output className="service-compose-notice">Edit and save these Compose options in YAML.</output>}
            <Suspense fallback={<p className="text-muted small">Loading Compose editor…</p>}>
              <ComposeEditor
                store={store}
                initialFormat={composeData.format}
                initialYaml={initialYaml}
                yamlOnly={saveAsYaml}
                onChange={(value, format, extras, error) => {
                  setComposeData({ value, format, extras, error });
                  if (format === 'json') setSaveAsYaml(false);
                }}
              />
            </Suspense>
          </>
        )}
        {!composeEditorOpen && (
          <div className="service-form-layout">
            <div className="service-form-sidebar">
              <div className="service-form-sidebar-header">
                <div className="fw-bold">
                  <WrapWords text={t('MULTI_SERVICE_SERVICES')} />
                </div>
                <button type="button" className="service-icon-button" aria-label="Add service" onClick={() => void saveBeforeAction(addService)()}>
                  <IconPlus size={20} aria-hidden="true" />
                </button>
              </div>
              <div className="w-full border-top">
                <div className="list-group list-group-transparent m-0">
                  {services.map((service, index) => (
                    <div
                      key={service._id}
                      className={clsx('list-group-item d-flex align-items-center service-selector', { active: index === activeService })}
                    >
                      <button
                        type="button"
                        className="service-selector-name"
                        aria-pressed={index === activeService}
                        onClick={() => void saveBeforeAction(setActiveService)(index)}
                      >
                        <span>
                          <span>
                            {service.name ||
                              t('MULTI_SERVICE_SERVICE_NAME', {
                                index: index + 1,
                              })}
                          </span>
                          {form.formState.errors.services?.[index] && <span className="ms-1 text-danger">*</span>}
                        </span>
                      </button>
                      {!service.isMain && (
                        <button
                          type="button"
                          className="service-icon-button ms-2"
                          aria-label={t('MULTI_SERVICE_REMOVE_SERVICE')}
                          onClick={(e) => {
                            e.stopPropagation();
                            void saveBeforeAction(removeService)(index);
                          }}
                        >
                          <IconX />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="service-form-content">
              <div className="col">
                {services[activeService] && (
                  <div className="service-config-compact">
                    <Select value={activeTab} onValueChange={setActiveTab}>
                      <SelectTrigger className="service-config-select" aria-label="Configuration section" value={activeTab}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {tabs.map(({ id, label, icon: Icon }) => (
                          <SelectItem key={id} value={id}>
                            <span className="service-config-option">
                              <Icon size={20} aria-hidden="true" />
                              <span>
                                {label}
                                {hasSectionErrors(id, activeService) ? <span className="text-danger"> (needs attention)</span> : null}
                              </span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <ul className="service-config-tabs nav">
                  {tabs.map(({ id, label, icon: Icon }) => (
                    <li className="nav-item nav-item-c" key={id}>
                      <button
                        type="button"
                        className={clsx('nav-link', { active: activeTab === id })}
                        aria-current={activeTab === id ? 'page' : undefined}
                        onClick={() => setActiveTab(id)}
                      >
                        <span className="nav-link-icon nav-link-icon-c">
                          <Icon size={24} />
                        </span>
                        <span className="nav-link-title nav-link-title-c">
                          <WrapWords text={label} />
                        </span>
                        {hasSectionErrors(id, activeService) && <span className="ms-1 text-danger">*</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="service-config-fields">
                {services.map((service, index) => (
                  <div key={service._id} className={clsx({ 'd-none': index !== activeService })}>
                    {sections.map(({ id, Config }) => (
                      <div key={id} className={clsx({ 'd-none': activeTab !== id })}>
                        <Config control={form.control} register={form.register} serviceIndex={index} errors={form.formState.errors} />
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
        <div className="service-form-footer">
          <Button disabled={composeEditorOpen || submitting} loading={submitting} type="submit" className={clsx({ 'd-none': composeEditorOpen })}>
            {submitLabel ?? t('MULTI_SERVICE_VALIDATE_ALL_SERVICES')}
          </Button>
          <Button
            className={clsx({ 'd-none': !composeEditorOpen })}
            type="button"
            disabled={Boolean(composeData.error) || !composeData.value.trim() || submitting}
            loading={saveAsYaml && submitting}
            onClick={handleComposeSave}
          >
            {saveAsYaml && composeData.format === 'yaml' ? (submitLabel ?? 'Save YAML') : t('SAVE')}
          </Button>
          <div
            className={clsx('text-muted small text-center', {
              'd-none': !composeEditorOpen,
            })}
          >
            <a
              href="https://runtipi.io/docs/reference/dynamic-compose"
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted small underline-offset-2 hover:underline"
            >
              {composeData.format === 'yaml' ? t('MULTI_SERVICE_YAML_REFERENCE') : t('MULTI_SERVICE_JSON_REFERENCE')}
            </a>
          </div>
          {initialYaml === undefined && (
            <Button
              type="button"
              variant="ghost"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void saveBeforeAction(() => {
                  setComposeEditorOpen((open) => !open);
                  setSaveAsYaml(false);
                })();
              }}
            >
              <span className="d-flex align-items-center">{composeEditorOpen ? t('MULTI_SERVICE_BACK_TO_FORM') : 'Compose editor'}</span>
            </Button>
          )}
        </div>
      </div>
    </form>
  );
});
