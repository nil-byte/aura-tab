import { assetsStore } from '../backgrounds/assets-store.js';
import { fetchBlobWithTimeout } from '../../shared/net.js';

const DIRECT_CACHE_WEBP_MAX_BYTES = 120 * 1024;

// Only a successful decode (or an explicit load on engines without decode)
// can promote a thumbnail to the displayed or persistent cache.
function decodeImage(image, src, signal) {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
        let settled = false;
        const settle = (ok) => {
            if (settled) return;
            settled = true;
            image.onload = null;
            image.onerror = null;
            signal?.removeEventListener('abort', abort);
            resolve(ok);
        };
        const abort = () => {
            settle(false);
            if (image.src === src) image.removeAttribute?.('src');
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (typeof image.decode === 'function') {
            image.src = src;
            Promise.resolve()
                .then(() => image.decode())
                .then(
                    () => settle(true),
                    () => settle(false)
                );
        } else {
            image.onload = () => settle(true);
            image.onerror = () => settle(false);
            image.src = src;
        }
    });
}

export const PHOTOS_THUMBNAIL_METHODS = {
    _initIntersectionObserver() {
        if (this._thumbIntersectionObserver) {
            this._thumbIntersectionObserver.disconnect();
        }
        const scrollContainer = this._photosBody?.parentElement;
        const gen = this._thumbLoadGeneration;
        const observer = new IntersectionObserver(
            (entries) => {
                if (
                    gen !== this._thumbLoadGeneration ||
                    observer !== this._thumbIntersectionObserver
                )
                    return;
                for (const entry of entries) {
                    if (entry.isIntersecting && entry.target.isConnected) {
                        const card = entry.target;
                        const img = card.querySelector('.photos-card-img');
                        if (img && img.dataset?.src && img.dataset?.thumbLoaded !== '1') {
                            this._enqueueThumbnail(img);
                        }
                        observer.unobserve(card);
                    }
                }
            },
            {
                root: scrollContainer || null,
                rootMargin: '300px 0px 300px 0px', // Preload images within 300px above/below viewport
                threshold: 0
            }
        );
        this._thumbIntersectionObserver = observer;
    },

    _observeCard(card) {
        if (!card || !this._thumbIntersectionObserver) return;
        this._thumbIntersectionObserver.observe(card);
    },

    _enqueueThumbnail(img) {
        if (!img || !(img instanceof HTMLImageElement)) return;
        const src = img.dataset?.src;
        if (!src || img.dataset?.thumbLoaded === '1') return;
        if (img.dataset?.thumbQueued === '1') return;
        const isLocalBlob = src.startsWith('blob:');
        if (!isLocalBlob && this._thumbLoadedCache.has(src)) {
            img.src = src;
            img.dataset.thumbLoaded = '1';
            this._markCardAsLoaded(img);
            return;
        }
        img.dataset.thumbQueued = '1';
        this._thumbLoadQueue.push(img);
        this._drainThumbQueue();
    },

    _canCommitThumbnail(img, gen) {
        return (
            gen === this._thumbLoadGeneration &&
            img.isConnected &&
            !img.closest('.photos-card[inert]')
        );
    },

    _drainThumbQueue() {
        if (this._thumbLoadPaused) return;
        const gen = this._thumbLoadGeneration;
        const signal = this._thumbLoadController.signal;
        while (!this._thumbLoadPaused && this._thumbInFlight < this._thumbMaxConcurrency) {
            const img = this._thumbLoadQueue.shift();
            if (!img) return;
            const src = img.dataset?.src;
            if (!src || !img.isConnected || img.dataset.thumbLoaded === '1') {
                delete img.dataset.thumbQueued;
                continue;
            }
            this._thumbInFlight++;
            void this._loadThumbnailInto(img, src, gen, signal)
                .catch(() => {})
                .finally(() => {
                    delete img.dataset.thumbQueued;
                    if (gen !== this._thumbLoadGeneration) return;
                    this._thumbInFlight--;
                    this._drainThumbQueue();
                });
        }
    },

    async _tryDisplayThumbnailBlob(img, id, blob, gen, signal) {
        if (!this._canCommitThumbnail(img, gen)) return false;
        const objectUrl = URL.createObjectURL(blob);
        let displayed = false;
        try {
            const ready = await decodeImage(img, objectUrl, signal);
            if (!ready || !this._canCommitThumbnail(img, gen)) return false;
            assetsStore.adoptObjectUrl(id, objectUrl);
            img.dataset.thumbLoaded = '1';
            this._markCardAsLoaded(img);
            displayed = true;
            return true;
        } finally {
            if (!displayed) {
                if (img.getAttribute('src') === objectUrl) img.removeAttribute('src');
                URL.revokeObjectURL(objectUrl);
            }
        }
    },

    async _tryApplyCachedFavoriteThumbnail(
        img,
        wallpaperId,
        { markChecking = false, fallbackSrc = '', gen = this._thumbLoadGeneration } = {}
    ) {
        try {
            let cachedBlob = null;
            let thumbnailVersion = 1;
            if (typeof assetsStore.getThumbnailWithMeta === 'function') {
                const meta = await assetsStore.getThumbnailWithMeta(wallpaperId);
                cachedBlob = meta?.blob || null;
                thumbnailVersion = Number(meta?.thumbnailVersion) || 1;
            } else {
                cachedBlob = await assetsStore.getThumbnail(wallpaperId);
            }
            if (!cachedBlob || !this._canCommitThumbnail(img, gen)) return false;
            const objectUrl = assetsStore.createObjectUrl(wallpaperId, cachedBlob);
            if (!objectUrl) return false;
            img.src = objectUrl;
            img.dataset.thumbLoaded = '1';
            this._markCardAsLoaded(img);
            if (markChecking) {
                assetsStore.setStatus(wallpaperId, 'checking').catch(() => {});
            } else {
                const targetVersion =
                    typeof assetsStore.getThumbnailVersion === 'function'
                        ? assetsStore.getThumbnailVersion()
                        : 2;
                if (!this._thumbUpgradeAttempted) {
                    this._thumbUpgradeAttempted = new Set();
                }
                if (
                    thumbnailVersion < targetVersion &&
                    !this._thumbUpgradeAttempted.has(wallpaperId)
                ) {
                    this._thumbUpgradeAttempted.add(wallpaperId);
                    this._scheduleCachedThumbnailUpgrade(img, wallpaperId, fallbackSrc, gen);
                }
            }
            return true;
        } catch {
            return false;
        }
    },

    _scheduleCachedThumbnailUpgrade(img, wallpaperId, fallbackSrc, gen) {
        if (typeof this._requestIdle !== 'function') return;
        const signal = this._thumbLoadController.signal;
        const epoch = this._assetCacheEpoch;
        const isCurrent = () =>
            !signal.aborted &&
            this._canCommitThumbnail(img, gen) &&
            this._canWriteCachedAsset(epoch);
        this._requestIdle(
            async () => {
                try {
                    if (!isCurrent()) return;
                    let upgradedBlob =
                        typeof assetsStore.upgradeThumbnailFromCache === 'function'
                            ? await assetsStore.upgradeThumbnailFromCache(wallpaperId)
                            : null;
                    if (!isCurrent()) return;
                    if (!upgradedBlob && fallbackSrc && /^https?:\/\//.test(fallbackSrc)) {
                        upgradedBlob = await assetsStore.compressToThumbnail(fallbackSrc);
                        if (upgradedBlob && isCurrent()) {
                            await assetsStore.saveThumbnail(wallpaperId, upgradedBlob, {
                                provider: 'favorite',
                                sourceUrl: fallbackSrc
                            });
                        }
                    }
                    if (!upgradedBlob || !isCurrent()) return;
                    const nextUrl = URL.createObjectURL(upgradedBlob);
                    const preloader = new Image();
                    preloader.decoding = 'async';
                    const ready = await decodeImage(preloader, nextUrl, signal);
                    if (!ready || !isCurrent()) {
                        URL.revokeObjectURL(nextUrl);
                        return;
                    }
                    img.src = nextUrl;
                    assetsStore.adoptObjectUrl?.(wallpaperId, nextUrl);
                } catch {}
            },
            { timeout: 1500 }
        );
    },

    async _loadThumbnailInto(img, src, gen, signal) {
        if (
            !img ||
            !src ||
            !this._canCommitThumbnail(img, gen) ||
            img.dataset.thumbLoaded === '1'
        ) {
            return;
        }
        const epoch = this._assetCacheEpoch;

        // Pause applies to dequeuing, not completion. An already observed card can finish
        // while dragging, but an old generation may never mark or cache a thumbnail.
        if (src.startsWith('blob:')) {
            if ((await decodeImage(img, src, signal)) && this._canCommitThumbnail(img, gen)) {
                img.dataset.thumbLoaded = '1';
                this._markCardAsLoaded(img);
            }
            return;
        }

        const card = img.closest('.photos-card');
        const wallpaperId = card?.dataset?.wallpaperId;
        const cacheable =
            wallpaperId && card?.dataset?.source === 'favorite' && !assetsStore.isDegraded();
        if (cacheable) {
            if (
                await this._tryApplyCachedFavoriteThumbnail(img, wallpaperId, {
                    fallbackSrc: src,
                    gen
                })
            ) {
                return;
            }
            if (!this._canCommitThumbnail(img, gen)) return;
            try {
                const fetched = await fetchBlobWithTimeout(src, { signal }, 12000);
                if (!this._canCommitThumbnail(img, gen)) return;
                if (
                    fetched.ok &&
                    fetched.blob?.size > 0 &&
                    (await this._tryDisplayThumbnailBlob(
                        img,
                        wallpaperId,
                        fetched.blob,
                        gen,
                        signal
                    ))
                ) {
                    this._saveFetchedThumbnailInBackground(wallpaperId, src, fetched.blob, epoch);
                    return;
                }
            } catch {
                // Direct image loading can still work when a host disallows CORS fetch.
            }
        }

        if (!this._canCommitThumbnail(img, gen)) return;
        const preloader = new Image();
        preloader.decoding = 'async';
        const loaded = await decodeImage(preloader, src, signal);
        if (!this._canCommitThumbnail(img, gen)) return;
        if (!loaded) {
            if (cacheable) {
                await this._tryApplyCachedFavoriteThumbnail(img, wallpaperId, {
                    markChecking: true,
                    gen
                });
            }
            return;
        }
        img.src = src;
        img.dataset.thumbLoaded = '1';
        if (this._thumbLoadedCache.size > 2000) this._thumbLoadedCache.clear();
        this._thumbLoadedCache.add(src);
        this._markCardAsLoaded(img);
        if (cacheable) this._cacheThumbnailInBackground(wallpaperId, src, epoch);
    },

    _saveFetchedThumbnailInBackground(wallpaperId, imageUrl, fetchedBlob, epoch) {
        this._requestIdle(
            async () => {
                try {
                    if (
                        !this._canWriteCachedAsset(epoch) ||
                        (await assetsStore.hasThumbnail(wallpaperId))
                    )
                        return;
                    if (!this._canWriteCachedAsset(epoch)) return;
                    const isSmallWebp =
                        fetchedBlob.type === 'image/webp' &&
                        fetchedBlob.size <= DIRECT_CACHE_WEBP_MAX_BYTES;
                    const blob = isSmallWebp
                        ? fetchedBlob
                        : (await assetsStore.compressBlobToThumbnail(fetchedBlob)) || fetchedBlob;
                    if (blob && this._canWriteCachedAsset(epoch)) {
                        await assetsStore.saveThumbnail(wallpaperId, blob, {
                            provider: 'favorite',
                            sourceUrl: imageUrl
                        });
                    }
                } catch {}
            },
            { timeout: 2000 }
        );
    },

    _cacheThumbnailInBackground(wallpaperId, imageUrl, epoch) {
        this._requestIdle(
            async () => {
                try {
                    if (
                        !this._canWriteCachedAsset(epoch) ||
                        (await assetsStore.hasThumbnail(wallpaperId))
                    )
                        return;
                    if (!this._canWriteCachedAsset(epoch)) return;
                    const blob = await assetsStore.compressToThumbnail(imageUrl);
                    if (blob && this._canWriteCachedAsset(epoch)) {
                        await assetsStore.saveThumbnail(wallpaperId, blob, {
                            provider: 'favorite',
                            sourceUrl: imageUrl
                        });
                    }
                } catch {}
            },
            { timeout: 2000 }
        );
    },

    _markCardAsLoaded(img) {
        const card = img?.closest('.photos-card');
        if (card) {
            requestAnimationFrame(() => {
                card.classList.add('is-loaded');
            });
        }
    }
};
