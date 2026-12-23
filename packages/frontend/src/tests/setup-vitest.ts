import { configure } from '@testing-library/react';
import * as matchers from '@testing-library/jest-dom/matchers';
import { expect } from 'vitest';

expect.extend(matchers);
// Shared runners can need longer than the usual second.
configure({ asyncUtilTimeout: 5000 });
