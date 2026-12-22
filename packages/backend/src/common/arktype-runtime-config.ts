import { configure } from 'arktype/config';

// Disable ArkType's eager JIT compilation so validation schemas do not pin
// >150 MiB of permanent compiled V8 code/AST pages at module load time.
configure({ jitless: true });
