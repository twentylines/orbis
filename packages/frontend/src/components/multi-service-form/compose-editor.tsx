import { dynamicComposeSchemaYaml } from '@runtipi/common/schemas/compose-yaml';
import { convertLegacyToYaml } from '@runtipi/common/schemas/utils/convert-legacy-schema';
import { dynamicComposeSchemaArk } from '@runtipi/common/schemas/dynamic-compose-ark';
import { useEffect, useState, useCallback } from 'react';
import { useMultiServiceStore } from '@/stores/multiServiceStore';
import { CodeEditor } from '@/components/code-editor/code-editor';
import { yaml as yamlLang } from '@codemirror/lang-yaml';
import { json as jsonLang } from '@codemirror/lang-json';
import { EditorView } from '@uiw/react-codemirror';
import { useTranslation } from 'react-i18next';
import { stringify } from 'yaml';
import { type } from 'arktype';
import { deepClean } from '@/utils/objects';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs/tabs';
import betterAjvErrors from 'better-ajv-errors';
import Ajv from 'ajv/dist/2020';
import { portableJsonSchema } from '@runtipi/common/schemas/portable-json-schema';
import { readComposeYaml, structuredComposeFromYaml } from './compose-form-source';

type Props = {
  onChange: (value: string, format: 'yaml' | 'json', error?: string) => void;
  initialFormat?: 'yaml' | 'json';
  initialYaml?: string;
  yamlOnly?: boolean;
};

const jsonSchema = portableJsonSchema(dynamicComposeSchemaArk.omit('schemaVersion').toJsonSchema({ fallback: { default: (ctx) => ctx.base } }));
const ajv = new Ajv({ allErrors: true });
ajv.addKeyword('message');
const validateJson = ajv.compile(jsonSchema);
const yamlExtensions = [yamlLang(), EditorView.lineWrapping];
const jsonExtensions = [jsonLang(), EditorView.lineWrapping];

export const ComposeEditor = ({ onChange, initialFormat = 'yaml', initialYaml, yamlOnly = false }: Props) => {
  const { t } = useTranslation();
  const { services, composeExtras, setIsDirty, isDirty: isDirtyStore } = useMultiServiceStore();
  const [error, setError] = useState<string | undefined>(undefined);
  const [formatNotice, setFormatNotice] = useState<string>();
  const [format, setFormat] = useState<'yaml' | 'json'>(initialYaml === undefined ? initialFormat : 'yaml');

  const getCanonicalStoreObject = useCallback(() => {
    const servicesWithoutIds = services.map(({ _id, ...rest }) => rest);
    return deepClean({ services: servicesWithoutIds, schemaVersion: 2 });
  }, [services]);

  const getCanonicalStoreYamlObject = useCallback(() => {
    return { ...deepClean(convertLegacyToYaml(getCanonicalStoreObject())), ...composeExtras };
  }, [composeExtras, getCanonicalStoreObject]);

  const [yamlValue, setYamlValue] = useState<string>(() => {
    if (initialYaml !== undefined) return initialYaml;
    try {
      return stringify(getCanonicalStoreYamlObject(), { nullStr: '' });
    } catch (e) {
      console.error('Failed to init yaml', e);
      return '';
    }
  });

  const [jsonValue, setJsonValue] = useState<string>(() => {
    if (initialYaml !== undefined) return '';
    try {
      const legacy = getCanonicalStoreObject();
      const { schemaVersion: _, ...rest } = legacy;
      return JSON.stringify(rest, null, 2);
    } catch (e) {
      console.error('Failed to init json', e);
      return '';
    }
  });

  const checkDirty = useCallback(
    (currentVal: string, currentFormat: 'yaml' | 'json', parsedYaml?: unknown) => {
      if (initialYaml !== undefined) {
        setIsDirty(currentVal !== initialYaml);
        return;
      }
      try {
        const storeObj = getCanonicalStoreObject();
        if (!currentVal.trim()) {
          setIsDirty(storeObj.services.length > 0);
          return;
        }

        if (currentFormat === 'yaml') {
          const editorObj = deepClean(parsedYaml);
          const storeYaml = getCanonicalStoreYamlObject();
          const isDirty = JSON.stringify(editorObj) !== JSON.stringify(storeYaml);

          setIsDirty(isDirty);
          return;
        }

        const parsed = JSON.parse(currentVal);
        const editorObj = { ...parsed, schemaVersion: 2 };
        const isDirty = JSON.stringify(deepClean(editorObj)) !== JSON.stringify(deepClean(storeObj));

        setIsDirty(isDirty);
      } catch (_e) {
        setIsDirty(true);
      }
    },
    [getCanonicalStoreObject, getCanonicalStoreYamlObject, initialYaml, setIsDirty],
  );

  const validateInput = useCallback(
    (newValue: string, currentFormat: 'yaml' | 'json') => {
      let currentError: string | undefined;
      let parsedYaml: unknown;

      if (newValue) {
        try {
          if (currentFormat === 'yaml') {
            parsedYaml = readComposeYaml(newValue);
            const res = dynamicComposeSchemaYaml(parsedYaml);

            if (res instanceof type.errors) {
              currentError = res.summary;
            } else {
              currentError = undefined;
            }
          } else {
            const parsedValue = JSON.parse(newValue);
            const valid = validateJson(parsedValue);

            if (valid) {
              currentError = undefined;
            } else {
              const formattedErrors = betterAjvErrors(jsonSchema, parsedValue, validateJson.errors, { format: 'cli', indent: 2 });
              currentError = formattedErrors;
            }
          }
        } catch (err) {
          console.error(err);
          currentError = currentFormat === 'yaml' ? t('MULTI_SERVICE_YAML_INVALID_FORMAT') : t('MULTI_SERVICE_JSON_INVALID_FORMAT');
        }
      } else {
        currentError = undefined;
      }

      if (currentError) {
        setIsDirty(true);
      } else {
        checkDirty(newValue, currentFormat, parsedYaml);
      }

      setError(currentError);
      onChange(newValue, currentFormat, currentError);
    },
    [checkDirty, onChange, setIsDirty, t],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: only want to run on mount
  useEffect(() => {
    if (format === 'yaml') {
      validateInput(yamlValue, 'yaml');
    } else {
      validateInput(jsonValue, 'json');
    }
  }, []);

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirtyStore) {
        e.preventDefault();
        return t('MULTI_SERVICE_UNSAVED_CHANGES_CONFIRM');
      }
    };

    if (isDirtyStore) {
      window.addEventListener('beforeunload', handleBeforeUnload);
    }

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isDirtyStore, t]);

  const handleFormatChange = (newFormat: string) => {
    if (newFormat === format) return;

    if (error) return;

    try {
      setFormatNotice(undefined);
      if (newFormat === 'json') {
        const legacy = structuredComposeFromYaml(readComposeYaml(yamlValue));
        if (!legacy) {
          setFormatNotice('Keep these Compose options in YAML to preserve them.');
          return;
        }
        const { schemaVersion: _, ...rest } = legacy;
        const newJson = JSON.stringify(rest, null, 2);

        setJsonValue(newJson);
        setFormat('json');
        validateInput(newJson, 'json');
      } else {
        const parsedJson = JSON.parse(jsonValue);
        const legacyInput = { ...parsedJson, schemaVersion: 2 };
        const parsedYaml = readComposeYaml(yamlValue) as Record<string, unknown>;
        const yamlExtras = Object.fromEntries(Object.entries(parsedYaml).filter(([key]) => key !== 'services' && key !== 'x-runtipi'));
        const yamlObj = { ...convertLegacyToYaml(legacyInput), ...yamlExtras };
        const newYaml = stringify(yamlObj, { nullStr: '' });

        setYamlValue(newYaml);
        setFormat('yaml');
        validateInput(newYaml, 'yaml');
      }
    } catch (e) {
      console.error('Failed to convert format', e);
    }
  };

  const handleYamlChange = (val: string) => {
    setFormatNotice(undefined);
    setYamlValue(val);
    validateInput(val, 'yaml');
  };

  const handleJsonChange = (val: string) => {
    setJsonValue(val);
    validateInput(val, 'json');
  };

  return (
    <div className="flex flex-col gap-2">
      {!yamlOnly && (
        <Tabs value={format} onValueChange={handleFormatChange} className="w-full">
          <TabsList>
            <TabsTrigger value="yaml" disabled={Boolean(error) && format !== 'yaml'}>
              YAML
            </TabsTrigger>
            <TabsTrigger value="json" disabled={Boolean(error) && format !== 'json'}>
              JSON
            </TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      <div className="w-full space-y-2">
        <div style={{ display: format === 'yaml' ? 'block' : 'none' }}>
          <CodeEditor
            label="Compose YAML"
            placeholder={t('MULTI_SERVICE_YAML_EDIT_PLACEHOLDER')}
            value={yamlValue}
            height="400px"
            extensions={yamlExtensions}
            onChange={handleYamlChange}
          />
        </div>

        {!yamlOnly && (
          <div style={{ display: format === 'json' ? 'block' : 'none' }}>
            <CodeEditor
              label="Compose JSON"
              placeholder={t('MULTI_SERVICE_JSON_EDIT_PLACEHOLDER')}
              value={jsonValue}
              height="400px"
              extensions={jsonExtensions}
              onChange={handleJsonChange}
            />
          </div>
        )}

        {error && <pre className="whitespace-pre-wrap m-2 text-danger">{error}</pre>}
        {!yamlOnly && formatNotice && <output className="service-compose-notice">{formatNotice}</output>}
      </div>
    </div>
  );
};
