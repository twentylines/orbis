import { expect, test } from 'bun:test';
import type { FormField } from '@/types/app.types';
import { installFieldDefault } from './form-validators';

const disk: FormField = { label: 'Disk Size', env_variable: 'DISK_SIZE', required: true, type: 'text', placeholder: '16' };

test('new installs use valid suggested sizes and preserve explicit catalogue choices', () => {
  expect(installFieldDefault(disk)).toMatchObject({ default: '16', placeholder: undefined });
  expect(installFieldDefault({ ...disk, type: 'number' }).default).toBe('16');
  expect(installFieldDefault({ ...disk, default: 0 }).default).toBe(0);
  expect(installFieldDefault({ ...disk, type: 'number', min: 32 }).default).toBeUndefined();
  expect(installFieldDefault({ ...disk, placeholder: 'Enter size' }).default).toBeUndefined();
});

test('examples and unselected options cannot silently become credentials or choices', () => {
  expect(installFieldDefault({ ...disk, type: 'password' }).default).toBeUndefined();
  expect(installFieldDefault({ ...disk, type: 'number', label: 'PIN', env_variable: 'ACCESS_PIN' }).default).toBeUndefined();
  expect(installFieldDefault({ ...disk, options: [{ value: '32', label: '32' }] }).default).toBeUndefined();
});
