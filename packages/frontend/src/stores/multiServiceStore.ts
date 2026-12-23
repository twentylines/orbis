import { createStore } from 'zustand';
import { type } from 'arktype';
import { dynamicComposeSchemaArk, type serviceSchemaArk } from '@runtipi/common/schemas/dynamic-compose-ark';
import { dynamicComposeSchemaYaml } from '@runtipi/common/schemas/compose-yaml';
import { composeExtras, structuredComposeFromYaml } from '@/components/multi-service-form/compose-form-source';
import toast from 'react-hot-toast';
import { deepClean } from '@/utils/objects';

type MultiServiceFormData = typeof dynamicComposeSchemaArk.infer;
type ServiceFormData = typeof serviceSchemaArk.infer;

interface ServiceWithId extends ServiceFormData {
  _id: string;
}

interface MultiServiceState {
  services: ServiceWithId[];
  composeExtras: Record<string, unknown>;
  activeService: number;
  isDirty: boolean;
  setActiveService: (tab: number) => void;
  addService: () => void;
  removeService: (index: number) => void;
  updateService: (index: number, serviceData: ServiceFormData) => void;
  updateFromJson: (services: MultiServiceFormData['services'], composeExtras: Record<string, unknown>) => void;
  updateFromYaml: (yamlData: unknown) => 'applied' | 'yaml-only' | 'invalid';
  setIsDirty: (dirty: boolean) => void;
}

export type ComposeDraft = { services: ServiceFormData[]; composeExtras: Record<string, unknown> };

const defaultService: ServiceFormData = {
  name: '',
  image: '',
  isMain: false,
  internalPort: 80,
  environment: [],
  volumes: [],
  addPorts: [],
};

const newApp: ComposeDraft = {
  services: [{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80 }],
  composeExtras: {},
};

function generateId(): string {
  return `service-${Math.random().toString(36).substring(2, 9)}`;
}

export function serviceProblem(values: MultiServiceFormData) {
  const res = dynamicComposeSchemaArk.omit('schemaVersion')(values);
  if (res instanceof type.errors) {
    console.error('Validating values:', values, res.summary);
    return 'Invalid configuration.';
  }
  if (values.services.filter((service) => service.isMain).length !== 1) return 'There must be exactly one main service.';
  if (new Set(values.services.map((service) => service.name)).size !== values.services.length) return 'Service names must be unique.';
  return null;
}

/** Every form owns its draft. Nothing typed in one may appear in the next. */
export const createMultiServiceStore = ({ services, composeExtras: extras }: ComposeDraft = newApp) =>
  createStore<MultiServiceState>()((set, get) => {
    const identify = (next: ServiceFormData[]) =>
      deepClean(next.map((service, index) => ({ ...service, _id: get()?.services[index]?._id ?? generateId() }))) as ServiceWithId[];
    const adopt = (next: ServiceFormData[], composeExtras: Record<string, unknown>) => {
      const identified = identify(next);
      const problem = serviceProblem({ schemaVersion: 2, services: identified });
      if (problem) toast.error(problem);
      else set({ services: identified, composeExtras, isDirty: false, activeService: identified[get().activeService] ? get().activeService : 0 });
      return !problem;
    };
    return {
      services: identify(services),
      composeExtras: extras,
      activeService: 0,
      isDirty: false,
      setActiveService: (tab) => set({ activeService: tab, isDirty: false }),

      addService: () => {
        const { services } = get();
        const added = { ...defaultService, _id: generateId(), name: `service-${services.length + 1}` };
        set({ isDirty: false, services: [...services, added], activeService: services.length });
      },

      removeService: (index) => {
        const { activeService, services } = get();
        if (services.length === 1) return;
        set({
          isDirty: false,
          services: services.filter((_, i) => i !== index),
          activeService: activeService === index ? 0 : activeService > index ? activeService - 1 : activeService,
        });
      },

      updateService: (index, serviceData) =>
        set(({ services }) => ({
          services: services.map((service, i) => (i === index ? (deepClean({ ...serviceData, _id: service._id }) as ServiceWithId) : service)),
        })),

      updateFromJson: (services, composeExtras) => {
        if (adopt(services, composeExtras)) toast.success('Services updated from JSON');
      },

      updateFromYaml: (yamlData) => {
        const source = dynamicComposeSchemaYaml(yamlData);
        if (source instanceof type.errors) {
          toast.error('Failed to update services from YAML');
          return 'invalid';
        }
        const legacy = structuredComposeFromYaml(source);
        if (!legacy) return 'yaml-only';
        if (!adopt(legacy.services, composeExtras(source))) return 'invalid';
        toast.success('Services updated from YAML');
        return 'applied';
      },

      setIsDirty: (isDirty) => set({ isDirty }),
    };
  });

export type MultiServiceStore = ReturnType<typeof createMultiServiceStore>;
