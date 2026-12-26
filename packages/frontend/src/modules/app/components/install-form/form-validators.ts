import type { FormField } from '@/types/app.types';
import isEmail from 'validator/lib/isEmail';
import isFQDN from 'validator/lib/isFQDN';
import isIP from 'validator/lib/isIP';
import isLength from 'validator/lib/isLength';
import isNumeric from 'validator/lib/isNumeric';
import isPort from 'validator/lib/isPort';
import isURL from 'validator/lib/isURL';
import matches from 'validator/lib/matches';

type ValidationError = {
  messageKey: string;
  params?: Record<string, string>;
};

export const validateField = (field: FormField, value: unknown): ValidationError | undefined => {
  if (field.required && !value && typeof value !== 'boolean') {
    return { messageKey: 'APP_INSTALL_FORM_ERROR_REQUIRED', params: { label: field.label } };
  }

  if (!value || typeof value !== 'string') {
    return undefined;
  }

  if (field.regex && !matches(value, field.regex)) {
    return { messageKey: field.pattern_error ?? 'APP_INSTALL_FORM_ERROR_REGEX', params: { label: field.label, pattern: field.regex } };
  }

  switch (field.type) {
    case 'text':
      if (field.max && value.length > field.max) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_MAX_LENGTH', params: { label: field.label, max: String(field.max) } };
      }
      if (field.min && value.length < field.min) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_MIN_LENGTH', params: { label: field.label, min: String(field.min) } };
      }
      break;
    case 'password':
      if (!isLength(value, { min: field.min || 0, max: field.max || 100 })) {
        return {
          messageKey: 'APP_INSTALL_FORM_ERROR_BETWEEN_LENGTH',
          params: { label: field.label, min: String(field.min), max: String(field.max) },
        };
      }
      break;
    case 'email':
      if (!isEmail(value)) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_INVALID_EMAIL', params: { label: field.label } };
      }
      break;
    case 'number':
      if (!isNumeric(value)) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_NUMBER', params: { label: field.label } };
      }
      break;
    case 'fqdn':
      if (!isFQDN(value)) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_FQDN', params: { label: field.label } };
      }
      break;
    case 'ip':
      if (!isIP(value)) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_IP', params: { label: field.label } };
      }
      break;
    case 'fqdnip':
      if (!isFQDN(value || '') && !isIP(value)) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_FQDNIP', params: { label: field.label } };
      }
      break;
    case 'url':
      if (!isURL(value)) {
        return { messageKey: 'APP_INSTALL_FORM_ERROR_URL', params: { label: field.label } };
      }
      break;
    default:
      break;
  }

  return undefined;
};

const validateDomain = (domain?: unknown): ValidationError | undefined => {
  if (typeof domain !== 'string' || !isFQDN(domain || '')) {
    return { messageKey: 'APP_INSTALL_FORM_ERROR_FQDN', params: { label: String(domain) } };
  }

  return undefined;
};

const validateLocalSubdomain = (subdomain?: unknown): ValidationError | undefined => {
  if (!subdomain) return { messageKey: 'APP_INSTALL_FORM_ERROR_REQUIRED', params: { label: 'localSubdomain' } };

  if (typeof subdomain !== 'string') {
    return { messageKey: 'APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_INVALID' };
  }

  if (!matches(subdomain, /^[a-zA-Z0-9-]{1,63}$/)) {
    return { messageKey: 'APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_FORMAT' };
  }

  return undefined;
};

export const hiddenTypes = ['random'];

export const validateAppConfig = (values: Record<string, unknown>, fields: FormField[]) => {
  const { exposed, exposedLocal, openPort, domain, localSubdomain, port, ...config } = values;

  const errors: Record<string, ValidationError | undefined> = {};

  for (const field of fields.filter((f) => !hiddenTypes.includes(f.type))) {
    const error = validateField(field, config[field.env_variable]);

    if (error) {
      errors[field.env_variable] = validateField(field, config[field.env_variable]);
    }
  }

  if (exposed) {
    const error = validateDomain(domain);

    if (error) {
      errors.domain = error;
    }
  }

  if (exposedLocal) {
    const error = validateLocalSubdomain(localSubdomain);

    if (error) {
      errors.localSubdomain = error;
    }
  }

  if (openPort && port && !isPort(String(port))) {
    errors.port = { messageKey: 'APP_INSTALL_FORM_ERROR_PORT', params: { port: String(port) } };
  }

  return errors;
};

// Some catalogues supply resource sizes only as examples. Leave credentials,
// addresses and free-form instructions for the user to fill in.
export function installFieldDefault(field: FormField): FormField {
  if (field.default !== undefined || !field.placeholder || field.options) return field;
  const value = field.placeholder.trim();
  const name = `${field.label} ${field.env_variable}`.replaceAll('_', ' ');
  if (/\b(pin|password|code|secret|token|key|otp|login|user|username)\b/i.test(name)) return field;
  const resource = /\b(cpu|cores?|ram|memory|disk|storage|size)\b/i.test(name);
  if (field.type !== 'number' && !(field.type === 'text' && resource)) return field;
  if (!/^\d+(?:\.\d+)?$/.test(value) || validateField(field, value)) return field;
  if (field.type === 'number' && (Number(value) < (field.min ?? Number.NEGATIVE_INFINITY) || Number(value) > (field.max ?? Number.POSITIVE_INFINITY)))
    return field;
  return { ...field, default: value, placeholder: undefined };
}
