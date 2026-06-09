import { describe, expect, it } from 'vitest';
import {
    LOCAL_DOC_KEYS,
    getDefaultLocalDocs,
    normalizeDeviceState,
    normalizeLocalMediaState,
    normalizeTransientQueues
} from '../scripts/platform/storage-model.js';

describe('storage-model current local state', () => {
    it('does not reserve unused local state keys in default docs', () => {
        const docs = getDefaultLocalDocs();

        expect(docs[LOCAL_DOC_KEYS.deviceState]).not.toHaveProperty('syncBudgetWarning');
        expect(docs[LOCAL_DOC_KEYS.deviceState]).not.toHaveProperty('restoreStatus');
        expect(docs[LOCAL_DOC_KEYS.localMediaState]).not.toHaveProperty('currentLocalFileId');
        expect(docs[LOCAL_DOC_KEYS.transientQueues]).toEqual({
            libraryDownloadQueueV1: {}
        });
    });

    it('drops unused local state keys while normalizing docs', () => {
        expect(normalizeDeviceState({
            currentBackground: { id: 'bg-1' },
            syncBudgetWarning: 'stale',
            restoreStatus: 'stale'
        })).toEqual(expect.not.objectContaining({
            syncBudgetWarning: expect.anything(),
            restoreStatus: expect.anything()
        }));

        expect(normalizeLocalMediaState({
            backgroundFiles: {},
            currentLocalFileId: 'stale'
        })).toEqual(expect.not.objectContaining({
            currentLocalFileId: expect.anything()
        }));

        expect(normalizeTransientQueues({
            libraryDownloadQueueV1: { pending: true },
            faviconRebuildQueue: { stale: true },
            backgroundRebuildQueue: { stale: true },
            restoreTasks: { stale: true }
        })).toEqual({
            libraryDownloadQueueV1: { pending: true }
        });
    });
});
