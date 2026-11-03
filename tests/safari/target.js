import { vi } from 'vitest';

// Run every Safari test against the Safari build target.
vi.mock('../../scripts/platform/target.js', () => ({
    PLATFORM: 'safari',
    IS_SAFARI: true
}));
